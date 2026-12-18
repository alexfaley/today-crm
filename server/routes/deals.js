// Маршруты: сделки
import { adoptValues, checkNew, noteLinked, sendDuplicate } from '../duplicate-answer.js';
import {
  db,
  int,
  fail,
  lossReason,
  idExists,
  stageKind,
  realReason,
  LOSS_REASON_REQUIRED,
  DELETE_REASON_REQUIRED,
  value,
  phoneValue,
  emailValue,
  placedPhone,
  validEmail,
  EMAIL_ERROR,
  companyByName,
  contactName,
  personName,
  nameParts,
  CONTACT_EMPTY,
  taskSchedule,
  required,
  customValueError,
  parseTags,
  event,
  runStageAutomation,
  priceValue,
  linkedEntityAllowed,
  entityEvent,
  liveDeal,
  dealContactsFor,
  entityAllowed,
  dealSelect,
  dealSelectParams,
  customFieldsFor,
  withAttachments,
  attachmentsFor,
  logDealChanges,
  linkedName,
  attachmentIdsFor,
  undo,
  API_ONLY_FIELD,
  activeUserExists,
} from '../core.js';
import { counted, langOf, ofCount } from '../undo.js';
import { translate } from '../../src/i18n.js';
import { need, needAny, signedIn, signedInOnly } from '../access/route-access.js';
import {
  can,
  dealScopeSql,
  mayAssignOwner,
  mayAssignTask,
  mayClearOwner,
  mayOwnEntity,
  ownerDeniedText,
  taskDeniedText,
  seeDeal,
  seeStage,
  taskScopeSql,
  visibilityOf,
} from '../access/policy.js';
import { HIDDEN_TEXT_ERROR, keepHiddenText, present, presentAll, presentPage } from '../access/present.js';
import { activityPage, sendActivity } from '../activity-page.js';
import { paging, sendPage } from '../paging.js';
import { dealQuery, DEAL_LIGHT_FROM } from '../deal-query.js';
import { dealBoard } from '../deal-board.js';
import { checklistCountsSql } from '../task-checklist.js';
import { publishComms } from '../comms/live.js';
import { THREAD, THREAD_PAGE_SQL, conversationExists } from '../comms/threads.js';
import { withUnseen } from '../comms/chat.js';
import { withMailThreads } from '../comms/mail.js';
// массовое действие за один раз: галочки или «все по фильтру»
// переписка сделки (описание — в docs/dev/performance.md): карточка несёт
// последние CARD_COMMUNICATIONS записей и курсор communications_before (номер самой ранней из них, если есть раньше;
// иначе null), раньше — GET /api/deals/:id/communications?before=&limit= страницами до COMMS_PAGE_MAX по ключу
// id < before на индексе idx_deal_communications_deal (deal_id, id). Ответ карточки не растёт с длиной переписки
export const CARD_COMMUNICATIONS = 30;
export const COMMS_PAGE_MAX = 50;
// link_name — имя подключения («ДемоТел») в строке звонка и в шапке окна переписки, по первичному ключу
export const COMMS_PAGE_SQL = `SELECT c.*,u.name author,l.name link_name FROM deal_communications c LEFT JOIN users u ON u.id=c.user_id
  LEFT JOIN integration_links l ON l.id=c.integration_id
  WHERE c.deal_id=@deal AND c.id<@before ORDER BY c.id DESC LIMIT @limit`;
// limit записей не раньше before (без before — последние) и курсор следующей страницы: одна лишняя строка говорит,
// что раньше ещё есть, — без счёта всей переписки
// thread — ключ разговора окна чата (server/comms/threads.js): только его сообщения, по индексу разговора
function communicationsPage(dealId, before, limit, thread = null) {
  const params = { deal: dealId, before: before ?? Number.MAX_SAFE_INTEGER, limit: limit + 1 };
  const rows = thread
    ? db.prepare(THREAD_PAGE_SQL).all({ ...params, key: thread })
    : db.prepare(COMMS_PAGE_SQL).all(params);
  const more = rows.length > limit;
  if (more) rows.pop();
  // письма — с размером и темой своей цепочки (server/comms/mail.js)
  return { rows: withMailThreads(db, withAttachments(rows)), before: more ? rows.at(-1).id : null };
}

const BULK_MAX = 10000,
  BULK_MAX_TEXT = '10 000';
// сделки с той же компанией или с общим контактом, кроме самой сделки. Список id — по индексам компании и связей
// контактов (скорость): прежнее условие через OR перебирало все сделки базы на каждое открытие карточки
function relatedDeals(req, deal, page) {
  const scope = dealScopeSql(req, 'd'),
    where = `d.id IN (SELECT id FROM deals WHERE company_id=@company UNION SELECT candidate.deal_id FROM deal_contacts linked JOIN deal_contacts candidate ON candidate.contact_id=linked.contact_id WHERE linked.deal_id=@id) AND d.deleted_at IS NULL AND d.id<>@id AND ${scope.sql}`,
    params = { ...scope.params, id: deal.id, company: deal.company_id };
  const total = db.prepare(`SELECT COUNT(*) n FROM deals d WHERE ${where}`).get(params).n;
  const items = db
    .prepare(
      `SELECT d.id,d.name,d.price,d.updated_at,s.name stage_name,s.color stage_color,p.name pipeline_name,u.name owner_name FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN users u ON u.id=d.owner_id WHERE ${where} ORDER BY d.updated_at DESC,d.id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, ...page });
  return { items, total };
}
// у контакта сделки есть другая открытая сделка в той же воронке: карточка предупреждает и даёт ссылку.
// Только видимые сотруднику, только пока сама сделка открыта
function openTwin(req, deal) {
  const scope = dealScopeSql(req, 'd');
  return (
    db
      .prepare(
        `SELECT d.id,d.name FROM deal_contacts linked JOIN deal_contacts candidate ON candidate.contact_id=linked.contact_id JOIN deals d ON d.id=candidate.deal_id JOIN stages s ON s.id=d.stage_id JOIN stages own ON own.id=@stage WHERE linked.deal_id=@id AND d.id<>@id AND d.deleted_at IS NULL AND s.kind='active' AND own.kind='active' AND s.pipeline_id=own.pipeline_id AND ${scope.sql} ORDER BY d.updated_at DESC,d.id DESC LIMIT 1`,
      )
      .get({ ...scope.params, id: deal.id, stage: deal.stage_id }) || null
  );
}
const linkContactToDeal = (dealId, contactId) =>
  db.prepare('INSERT INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(dealId, contactId);
const setDealContact = (dealId, contactId) =>
  db.prepare('UPDATE deals SET contact_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(contactId, dealId);
const stageNameOf = stageId => db.prepare('SELECT name FROM stages WHERE id=?').get(stageId).name;
// теги после массового действия: add дописывает без повторов, remove снимает названные, replace заменяет набор
function mergeTags(previous, incoming, mode) {
  if (mode === 'replace') return incoming;
  if (mode === 'add') return parseTags([...previous, ...incoming].join(','));
  const dropped = new Set(incoming.map(tag => tag.toLocaleLowerCase('ru')));
  return previous.filter(tag => !dropped.has(tag.toLocaleLowerCase('ru')));
}
export default function registerDealsRoutes(app) {
  // номер сделки, которую создадут следующей: id в SQLite — наибольший + 1; сервер однопоточный, запись синхронная,
  // поэтому внутри транзакции номер совпадает с id новой сделки. Название по умолчанию — «#номер», как в ссылке
  // сделки (src/deal-number.js показывает его серой подсказкой)
  const nextDealNumber = () => (db.prepare('SELECT MAX(id) n FROM deals').get().n || 0) + 1;
  const dealNumberName = id => `#${id}`;
  // корзина страницами: сначала удалённые последними, общее число — в X-Total-Count
  app.get('/api/trash/deals', signedIn, (req, res) => {
    const scope = dealScopeSql(req, 'd'),
      where = `d.deleted_at IS NOT NULL AND ${scope.sql}`,
      params = scope.params,
      page = paging(req.query, { fallback: 500 });
    const total = db.prepare(`SELECT COUNT(*) n FROM deals d WHERE ${where}`).get(params).n;
    const items = db
      .prepare(
        `SELECT d.id,d.name,d.price,d.deleted_at,d.loss_reason,u.name owner_name,s.name stage_name FROM deals d LEFT JOIN users u ON u.id=d.owner_id JOIN stages s ON s.id=d.stage_id WHERE ${where} ORDER BY d.deleted_at DESC,d.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...params, ...page });
    sendPage(res, items, total, page);
  });
  // до общей проверки /api/deals/:id — иначе «board» и «facets» приняли бы за номер сделки
  // доска: по каждому этапу — число, сумма и первые карточки (per, по умолчанию 50); per=0 — только числа
  app.get('/api/deals/board', signedIn, (req, res) => {
    const query = dealQuery(req, { board: true });
    if (query.error) return fail(res, query.status || 400, query.error);
    const per = Math.min(200, Math.max(0, Number.parseInt(req.query.per ?? '50', 10) || 0));
    res.json(dealBoard(req, query, per));
  });
  // источники и теги для окна фильтра — по всем сделкам воронки, а не по загруженным
  app.get('/api/deals/facets', signedIn, (req, res) => {
    const query = dealQuery({ ...req, query: { pipeline_id: req.query.pipeline_id } });
    if (query.error) return fail(res, query.status || 400, query.error);
    const rows = db
      .prepare(
        `SELECT d.source,d.tags ${DEAL_LIGHT_FROM} WHERE ${query.where} AND (COALESCE(d.source,'')<>'' OR COALESCE(d.tags,'')<>'')`,
      )
      .all(query.params);
    const sources = new Set(),
      tags = new Map();
    for (const row of rows) {
      const source = String(row.source || '').trim();
      if (source) sources.add(source);
      for (const tag of String(row.tags || '')
        .split(',')
        .map(x => x.trim())
        .filter(Boolean))
        tags.set(tag, (tags.get(tag) || 0) + 1);
    }
    // сколько сделок из каждого источника — для настройки воронки
    const sourceCounts = db
      .prepare(
        `SELECT COALESCE(NULLIF(TRIM(d.source),''),'Без источника') name,COUNT(*) n ${DEAL_LIGHT_FROM} WHERE ${query.where} GROUP BY 1 ORDER BY 2 DESC,1`,
      )
      .all(query.params)
      .map(r => [r.name, r.n]);
    res.json({
      sources: [...sources].sort((a, b) => a.localeCompare(b, 'ru')),
      tags: [...tags].sort((a, b) => b[1] - a[1]),
      sourceCounts,
    });
  });
  app.post('/api/deals/bulk', needAny('deals.edit', 'deals.delete'), (req, res) => {
    const action = req.body.action;
    let ids = req.body.ids;
    // право — по виду действия, до любого чтения и записи
    if (!['owner', 'stage', 'task', 'delete', 'field', 'tags'].includes(action))
      return fail(res, 400, 'Неизвестное действие');
    if (!can(req, action === 'task' ? 'tasks.create' : action === 'delete' ? 'deals.delete' : 'deals.edit'))
      return fail(res, 403, 'Нет прав на это действие');
    // «выбрать все по фильтру»: браузер шлёт тот же запрос, что и для доски, и сколько сделок видел на экране.
    // Если с тех пор список изменился (кто-то добавил или перенёс сделку), действие не выполняется — пусть человек
    // посмотрит на новый список
    if (typeof req.body.query === 'string') {
      const query = dealQuery({
        ...req,
        query: Object.fromEntries(new URLSearchParams(req.body.query.slice(0, 30000))),
      });
      if (query.error) return fail(res, query.status || 400, query.error);
      ids = db
        .prepare(`SELECT d.id ${DEAL_LIGHT_FROM} WHERE ${query.where} ORDER BY d.id LIMIT ${BULK_MAX + 1}`)
        .all(query.params)
        .map(r => r.id);
      if (ids.length > BULK_MAX)
        return fail(res, 400, `За один раз — не больше ${BULK_MAX_TEXT} сделок, сузьте фильтр`);
      if (ids.length !== Number(req.body.expected))
        return fail(res, 409, 'Список сделок изменился, пока вы выбирали. Проверьте выбор и повторите');
    }
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > BULK_MAX ||
      ids.some(id => !int(id)) ||
      new Set(ids.map(Number)).size !== ids.length
    )
      return fail(res, 400, `Выберите от 1 до ${BULK_MAX_TEXT} сделок без повторов`);
    // невидимая сделка — как несуществующая: охват роли входит в тот же запрос
    const scope = dealScopeSql(req, 'd');
    const rows = db
      .prepare(
        `SELECT d.id,d.owner_id,d.stage_id,d.tags FROM deals d WHERE d.deleted_at IS NULL AND d.id IN (SELECT value FROM json_each(@ids)) AND ${scope.sql}`,
      )
      .all({ ...scope.params, ids: JSON.stringify(ids.map(Number)) });
    if (rows.length !== ids.length) return fail(res, 404, 'Одна из сделок не найдена');
    const owner = int(req.body.owner_id),
      stage = int(req.body.stage_id),
      reason = lossReason(req.body.loss_reason ?? '');
    const field = int(req.body.field_id),
      fieldRow =
        action === 'field'
          ? db.prepare("SELECT * FROM custom_fields WHERE id=? AND entity_type='deal'").get(field)
          : null;
    const fieldValue = typeof req.body.value === 'string' ? req.body.value.trim() : null;
    const tagMode = req.body.mode;
    const tagInput = typeof req.body.tags === 'string' ? req.body.tags : null;
    let tagUpdates = [];
    if (action === 'owner' && !activeUserExists(owner)) return fail(res, 400, 'Проверьте ответственного');
    // ответственного ставят в пределах охвата роли; кому сделка уже принадлежит, тот остаётся
    if (action === 'owner' && rows.some(row => row.owner_id !== owner) && !mayAssignOwner(req, owner))
      return fail(res, 403, ownerDeniedText(req));
    if (action === 'stage' && !seeStage(req, stage)) return fail(res, 400, 'Этап не найден');
    if (action === 'stage' && reason === null) return fail(res, 400, 'Проверьте причину отказа');
    if (action === 'stage' && stageKind(stage) === 'lost' && !realReason(reason))
      return fail(res, 400, LOSS_REASON_REQUIRED);
    // удаление — только с причиной закрытия, везде
    if (action === 'delete' && !realReason(reason)) return fail(res, 400, DELETE_REASON_REQUIRED);
    // today CRM: задача на много сделок — тип, срок со временем, «важная», исполнитель: сотрудник или ответственный каждой сделки
    const toDealOwner = req.body.owner_mode === 'deal',
      taskType = value(req.body.task_type, 50) || 'Связаться',
      taskPlan = action === 'task' ? taskSchedule(req.body) : null;
    if (
      action === 'task' &&
      (!required(req.body.title, 500) || !taskPlan || (!toDealOwner && !activeUserExists(owner || req.user.id)))
    )
      return fail(res, 400, 'Проверьте задачу');
    // «ответственному сделки»: отключённый ответственный задачу не получит — человек выбирает исполнителя сам
    const offOwners =
      action === 'task' && toDealOwner ? rows.filter(row => row.owner_id && !activeUserExists(row.owner_id)).length : 0;
    if (offOwners)
      return fail(res, 400, `У${ofCount(offOwners, 'deal').slice(1)} ответственный отключён — выберите исполнителя`);
    // исполнитель задачи — в пределах охвата роли
    if (
      action === 'task' &&
      (toDealOwner ? rows.map(row => row.owner_id || req.user.id) : [owner || req.user.id]).some(
        id => !mayAssignTask(req, id),
      )
    )
      return fail(res, 403, taskDeniedText(req));
    if (action === 'field') {
      const badField = !fieldRow || fieldValue === null || fieldValue.length > 1000;
      if (badField) return fail(res, 400, 'Проверьте поле');
      if (fieldRow.api_only) return fail(res, 403, API_ONLY_FIELD);
      const fieldProblem = customValueError(fieldRow, fieldValue);
      if (fieldProblem) return fail(res, 400, fieldProblem);
    }
    if (action === 'tags') {
      const modeKnown = ['add', 'remove', 'replace'].includes(tagMode);
      if (!modeKnown || tagInput === null || tagInput.length > 1000) return fail(res, 400, 'Проверьте теги');
      const incoming = parseTags(tagInput);
      if (!incoming.length && tagMode !== 'replace') return fail(res, 400, 'Укажите теги');
      tagUpdates = rows.map(row => ({
        id: row.id,
        tags: mergeTags(parseTags(row.tags || ''), incoming, tagMode).join(', '),
      }));
      if (tagUpdates.some(item => item.tags.length > 1000)) return fail(res, 400, 'Слишком много тегов');
    }
    if (!['owner', 'stage', 'task', 'delete', 'field', 'tags'].includes(action)) {
      return fail(res, 400, 'Неизвестное действие');
    }
    const n = rows.length,
      lang = langOf(req),
      of = (text, extra) => translate(lang, text, { 0: ofCount(n, 'deal', lang), ...extra });
    const label = {
      owner: () => of('Ответственный изменён {0}'),
      stage: () => {
        const moved = rows.filter(row => row.stage_id !== stage).length;
        return translate(lang, '{0} в «{1}»', { 0: counted(moved, 'deal', 'moved', lang), 1: stageNameOf(stage) });
      },
      task: () => counted(n, 'task', 'created', lang),
      field: () => of('Поле «{1}» изменено {0}', { 1: fieldRow.name }),
      tags: () => of('Теги изменены {0}'),
      delete: () => counted(n, 'deal', 'deleted', lang),
    }[action]();
    const rowIds = rows.map(row => row.id);
    const tracker = undo.start(label).watch('deals', rowIds);
    if (action === 'field') tracker.watchValues(field, rowIds);
    const actor = req.user.id;
    // что делать с одной сделкой для каждого действия
    const applyTo = {
      owner(row) {
        db.prepare('UPDATE deals SET owner_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(owner, row.id);
        event(row.id, actor, 'Ответственный изменён');
      },
      stage(row) {
        if (row.stage_id === stage) return;
        const savedReason = stageKind(stage) === 'lost' ? reason : '';
        db.prepare('UPDATE deals SET stage_id=?,loss_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(
          stage,
          savedReason,
          row.id,
        );
        const suffix = savedReason ? ` · ${savedReason}` : '';
        event(row.id, actor, `Этап изменён: ${stageNameOf(stage)}${suffix}`);
        runStageAutomation(row.id, stage, row.owner_id, actor);
      },
      task(row) {
        const assignee = toDealOwner ? row.owner_id || actor : owner || actor;
        db.prepare(
          'INSERT INTO tasks (title,task_type,due_at,duration_minutes,all_day,deal_id,owner_id,created_by,important) VALUES (?,?,?,?,?,?,?,?,?)',
        ).run(
          req.body.title.trim(),
          taskType,
          taskPlan.due_at,
          taskPlan.duration_minutes,
          taskPlan.all_day,
          row.id,
          assignee,
          actor,
          req.body.important === true ? 1 : 0,
        );
        event(row.id, actor, 'Задача создана массовым действием');
      },
      field(row) {
        db.prepare(
          'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
        ).run(field, row.id, fieldValue);
        event(row.id, actor, `Поле «${fieldRow.name}» изменено`);
      },
      tags(row) {
        const update = tagUpdates.find(item => item.id === row.id);
        db.prepare('UPDATE deals SET tags=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(update.tags, row.id);
        event(row.id, actor, 'Теги изменены');
      },
      delete(row) {
        event(row.id, actor, `Сделка перемещена в корзину · причина: ${reason}`);
        db.prepare('UPDATE deals SET loss_reason=?,deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(reason, row.id);
      },
    }[action];
    const undoAction = db.transaction(() => {
      rows.forEach(applyTo);
      return tracker.finish(req.user.id);
    })();
    res.json({ ok: true, updated: rows.length, undo: undoAction });
  });
  app.post('/api/deals/:id/restore', need('deals.create'), (req, res) => {
    const id = int(req.params.id),
      deal = db.prepare('SELECT id,owner_id,deleted_at FROM deals WHERE id=?').get(id);
    // невидимая сделка в корзине — как отсутствующая
    if (!deal || !deal.deleted_at || !seeDeal(req, id, { withDeleted: true }))
      return fail(res, 404, 'Сделка не найдена в корзине');
    db.prepare('UPDATE deals SET deleted_at=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
    event(id, req.user.id, 'Сделка восстановлена');
    res.json({ ok: true });
  });
  app.post('/api/deals/quick', need('deals.create'), (req, res) => {
    const stage = int(req.body.stage_id),
      stageRow = db.prepare('SELECT kind FROM stages WHERE id=?').get(stage),
      money = priceValue(req.body.price ?? 0);
    const name = value(req.body.name, 255),
      contactName = value(req.body.contact_name, 255),
      phone = value(req.body.contact_phone, 80),
      email = emailValue(req.body.contact_email),
      companyName = value(req.body.company_name, 255),
      address = value(req.body.company_address, 500),
      // с «Создать сделку с этим контактом» форма контакта присылает и рабочий телефон: для поиска и дописывания
      linkFound = req.body.link_duplicate === true,
      workPhone = linkFound ? value(req.body.contact_work_phone, 80) : '';
    const existingContact = int(req.body.contact_id),
      existingCompany = int(req.body.company_id),
      owner = int(req.body.owner_id) || req.user.id;
    // этап невидимой воронки — как несуществующий
    if (!seeStage(req, stage)) return fail(res, 400, 'Этап не найден');
    if (
      !stageRow ||
      stageRow.kind !== 'active' ||
      money === null ||
      (address && !companyName) ||
      (existingContact && (contactName || phone || email)) ||
      (existingCompany && companyName) ||
      // невидимый контакт или компания — как несуществующие
      !linkedEntityAllowed(req, existingContact, existingCompany) ||
      !activeUserExists(owner)
    )
      return fail(res, 400, 'Проверьте данные быстрого добавления');
    if (!validEmail(email)) return fail(res, 400, EMAIL_ERROR);
    if (!mayAssignOwner(req, owner)) return fail(res, 403, ownerDeniedText(req));
    if ((contactName || phone || email) && !can(req, 'contacts.create'))
      return fail(res, 403, 'Нет прав на создание контакта');
    if (companyName && !can(req, 'contacts.create')) return fail(res, 403, 'Нет прав на создание компании');
    if ((contactName || phone || email || companyName) && !mayOwnEntity(req, owner))
      return fail(res, 403, 'Можно назначать только себе');
    // тот же телефон или почта — 409 с найденным; «Привязать к сделке» (link_duplicate) — сделка с найденным
    const quickPlaced = placedPhone(phone);
    const dup =
      contactName || phone || email
        ? checkNew(req, 'contact', {
            name: contactName,
            phone: quickPlaced.phone,
            work_phone: [quickPlaced.work_phone, workPhone].filter(Boolean).join(', '),
            email,
            company_id: existingCompany || null,
          })
        : {};
    if (dup.hit && !dup.force && !dup.link) return sendDuplicate(req, res, 'contact', dup.hit);
    let enriched = false;
    const dealId = db.transaction(() => {
      let companyId = existingCompany || null,
        contactId = existingContact || null;
      if (companyName) {
        companyId = db
          .prepare('INSERT INTO companies (name,owner_id,address) VALUES (?,?,?)')
          .run(companyName, owner, address).lastInsertRowid;
        entityEvent('company', companyId, owner, 'Компания создана при быстром добавлении сделки');
      }
      if (dup.link) contactId = dup.hit.id;
      else if (contactName || phone || email) {
        const placed = placedPhone(phone);
        const person = contactName
          ? nameParts(contactName)
          : { name: email || phone, first_name: email || phone, last_name: '' };
        contactId = db
          .prepare(
            'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id,phone,work_phone,email,duplicate_ok) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          .run(
            person.name,
            person.first_name,
            person.last_name,
            companyId,
            owner,
            placed.phone,
            placed.work_phone,
            email,
            dup.force ? 1 : 0,
          ).lastInsertRowid;
        entityEvent('contact', contactId, owner, 'Контакт создан при быстром добавлении сделки');
        if (dup.force)
          entityEvent('contact', contactId, req.user.id, `Оставлен дублем #${dup.hit.id} по решению администратора`);
      }
      const created = db
        .prepare(
          'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,tags,description) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(
          name || dealNumberName(nextDealNumber()),
          stage,
          companyId,
          contactId,
          owner,
          money,
          value(req.body.source, 255),
          value(req.body.tags, 1000),
          value(req.body.description, 10000),
        );
      const newId = created.lastInsertRowid;
      if (contactId) linkContactToDeal(newId, contactId);
      event(newId, owner, 'Сделка создана');
      if (dup.link) {
        event(newId, req.user.id, 'Контакт с тем же телефоном или почтой уже был в базе: сделка заведена с ним');
        noteLinked('contact', contactId, newId, req.user.id);
        // галочка «Дописать в контакт»: новые телефоны и почта уходят в найденный; контакт уже
        // виден через новую сделку, дальше решают права на правку и на контактные данные
        if (req.body.enrich === true)
          enriched = adoptValues(req, 'contact', contactId, { phone, work_phone: workPhone, email }, req.user.id);
      }
      runStageAutomation(newId, stage, owner, owner);
      return newId;
    })();
    return res
      .status(201)
      .json(dup.link ? { id: dealId, contact_id: dup.hit.id, linked: true, enriched } : { id: dealId });
  });
  // номер будущей сделки — им «Новая сделка» заполняет название; пустое название сервер тоже
  // заменяет номером, поэтому совпадение не обязательно
  app.get('/api/deals/next-number', signedIn, (_req, res) => res.json({ number: nextDealNumber() }));
  // видимость сделки проверяется здесь для всех ручек /api/deals/:id/… (охват роли — server/access/policy.js).
  // Невидимая сделка отвечает так же, как несуществующая: 404 с тем же текстом, чтобы по ответу нельзя было
  // узнать, есть ли такая сделка. Слой требует только вход (signedInOnly): можно ли писать, решает объявление
  // самого маршрута после него, поэтому запись в невидимую сделку — тоже 404, а не 403
  app.use('/api/deals/:id', signedInOnly, (req, res, next) => {
    if (!seeDeal(req, int(req.params.id))) return fail(res, 404, 'Сделка не найдена');
    next();
  });
  app.post('/api/deals/:id/duplicate', need('deals.create'), (req, res) => {
    const sourceId = int(req.params.id),
      source = db.prepare('SELECT * FROM deals WHERE id=? AND deleted_at IS NULL').get(sourceId);
    const stage = db
      .prepare(
        "SELECT id FROM stages WHERE pipeline_id=(SELECT pipeline_id FROM stages WHERE id=?) AND kind='active' ORDER BY sort_order,id LIMIT 1",
      )
      .get(source.stage_id);
    if (!stage) return fail(res, 409, 'В воронке нет активного этапа');
    const contacts = dealContactsFor(req, sourceId);
    const keepsMainContact = contacts.some(item => item.id === source.contact_id);
    const contactId = keepsMainContact ? source.contact_id : contacts[0]?.id || null;
    const companyKept = source.company_id && entityAllowed(req, 'company', source.company_id);
    const companyId = companyKept ? source.company_id : null;
    const ownerKept = source.owner_id && mayAssignOwner(req, source.owner_id);
    const ownerId = ownerKept ? source.owner_id : req.user.id;
    const suffix = ' (копия)',
      name = source.name.slice(0, 255 - suffix.length) + suffix;
    const id = db.transaction(() => {
      const created = db
        .prepare(
          'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,tags,description) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(
          name,
          stage.id,
          companyId,
          contactId,
          ownerId,
          source.price,
          source.source,
          source.tags,
          source.description,
        );
      const copyId = created.lastInsertRowid;
      contacts.forEach(contact => linkContactToDeal(copyId, contact.id));
      db.prepare(
        "INSERT INTO custom_field_values (field_id,entity_id,value) SELECT v.field_id,?,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='deal' WHERE v.entity_id=?",
      ).run(copyId, sourceId);
      event(copyId, req.user.id, `Сделка создана как копия #${sourceId}`);
      runStageAutomation(copyId, stage.id, ownerId, req.user.id);
      return copyId;
    })();
    return res.status(201).json({ id });
  });
  // today CRM: фильтр, поиск и сортировку сделок считает сервер (server/deal-query.js).
  // Список и колонка доски — страницами с общим числом в X-Total-Count; без limit — до 3 000, как было.
  app.get('/api/deals', signedIn, (req, res) => {
    const query = dealQuery(req);
    if (query.error) return fail(res, query.status || 400, query.error);
    const page = paging(req.query, { fallback: 3000, max: 3000 });
    const total = db.prepare(`SELECT COUNT(*) n ${DEAL_LIGHT_FROM} WHERE ${query.where}`).get(query.params).n;
    sendPage(
      res,
      presentAll(
        req,
        'deal',
        // новые входящие на карточке колонки (окно чата): один запрос на страницу
        withUnseen(
          db
            .prepare(`${dealSelect(req)} WHERE ${query.where} ${query.order} LIMIT @limit OFFSET @offset`)
            .all({ ...query.params, ...dealSelectParams(req), ...page }),
        ),
      ),
      total,
      page,
    );
  });
  app.get('/api/deals/:id/activity', signedIn, (req, res) =>
    sendActivity(
      res,
      presentPage(visibilityOf(req), 'activity', activityPage(db, 'deal', int(req.params.id), req.query)),
    ),
  );
  // другие сделки контакта и компании страницами (вкладка «Другие сделки»), сначала изменённые последними
  app.get('/api/deals/:id/related', signedIn, (req, res) => {
    const deal = db.prepare('SELECT id,company_id FROM deals WHERE id=?').get(int(req.params.id));
    const page = paging(req.query, { fallback: 100 });
    const { items, total } = relatedDeals(req, deal, page);
    sendPage(res, presentAll(req, 'deal', items), total, page);
  });
  app.get('/api/deals/:id', signedIn, (req, res) => {
    const deal = db
      .prepare(`${dealSelect(req)} WHERE d.id=@id AND d.deleted_at IS NULL`)
      .get({ ...dealSelectParams(req), id: int(req.params.id) });
    if (!deal) return fail(res, 404, 'Сделка не найдена');
    const related = relatedDeals(req, deal, { limit: 100, offset: 0 });
    const stageSince =
      db
        .prepare(
          "SELECT created_at FROM activity WHERE deal_id=? AND event LIKE 'Этап изменён:%' ORDER BY id DESC LIMIT 1",
        )
        .get(deal.id)?.created_at || deal.created_at;
    const history = activityPage(db, 'deal', deal.id);
    const comms = communicationsPage(deal.id, null, CARD_COMMUNICATIONS);
    const taskScope = taskScopeSql(req, 't');
    const card = {
      ...deal,
      stage_since: stageSince,
      contacts: dealContactsFor(req, deal.id).map(contact => ({
        ...contact,
        custom_fields: customFieldsFor('contact', contact.id),
      })),
      related_deals: related.items,
      related_total: related.total,
      open_twin: openTwin(req, deal),
      notes: withAttachments(
        db
          .prepare(
            'SELECT n.*,u.name author FROM notes n LEFT JOIN users u ON u.id=n.user_id WHERE deal_id=? ORDER BY n.id DESC',
          )
          .all(deal.id),
      ),
      communications: comms.rows,
      communications_before: comms.before,
      activity: history.items,
      activity_total: history.total,
      tasks: withAttachments(
        db
          .prepare(
            `SELECT t.*,u.name owner_name,${checklistCountsSql('t')} FROM tasks t LEFT JOIN users u ON u.id=t.owner_id WHERE t.deal_id=@deal AND t.deleted_at IS NULL AND ${taskScope.sql} ORDER BY t.completed_at IS NOT NULL,t.due_at`,
          )
          .all({ ...taskScope.params, deal: deal.id }),
      ),
      custom_fields: customFieldsFor('deal', deal.id),
      attachments: attachmentsFor('deal', deal.id),
    };
    // что роли не видно (телефоны, примечания, файлы) — убирает present по ключам ответа; без переписки (see.notes)
    // нет и курсора
    const shown = present(req, 'deal', card);
    if (!shown.communications.length && shown.communications_before) shown.communications_before = null;
    res.json(shown);
  });
  // переписка сделки раньше курсора (before — номер записи, без него — последние), по COMMS_PAGE_MAX; следующий курсор —
  // в X-Next-Before, нет его — раньше ничего. Права и вид строк — как у ленты карточки; невидимая сделка и сделка
  // в корзине — 404 (слой видимости /api/deals/:id выше). thread — только один разговор (окно чата):
  // ключ из строки ленты; разговора нет в этой сделке — 404
  app.get('/api/deals/:id/communications', signedIn, (req, res) => {
    const before = req.query.before === undefined ? null : int(req.query.before);
    if (before === null && req.query.before !== undefined) return fail(res, 400, 'Проверьте курсор before');
    const limit = Math.min(COMMS_PAGE_MAX, Math.max(1, Number.parseInt(req.query.limit, 10) || COMMS_PAGE_MAX));
    const dealId = int(req.params.id);
    let thread = null;
    if (req.query.thread !== undefined) {
      if (typeof req.query.thread !== 'string' || !THREAD.test(req.query.thread))
        return fail(res, 400, 'Проверьте ключ переписки');
      thread = req.query.thread;
      if (!conversationExists(dealId, thread)) return fail(res, 404, 'Переписка не найдена');
    }
    const page = communicationsPage(dealId, before, limit, thread);
    const rows = presentAll(req, 'communication', page.rows);
    if (rows.length && page.before) {
      res.set('X-Next-Before', String(page.before));
      res.set('Access-Control-Expose-Headers', 'X-Next-Before');
    }
    res.json(rows);
  });
  app.post('/api/deals', need('deals.create'), (req, res) => {
    const stage = int(req.body.stage_id),
      contact = int(req.body.contact_id),
      company = int(req.body.company_id),
      owner = int(req.body.owner_id) || req.user.id,
      money = priceValue(req.body.price ?? 0),
      reason = lossReason(req.body.loss_reason ?? '');
    // этап невидимой воронки — как несуществующий
    if (!seeStage(req, stage)) return fail(res, 400, 'Этап не найден');
    if (
      (req.body.name != null && typeof req.body.name !== 'string') ||
      money === null ||
      reason === null ||
      // невидимый контакт или компания — как несуществующие
      !linkedEntityAllowed(req, contact, company) ||
      !activeUserExists(owner)
    )
      return fail(res, 400, 'Проверьте данные сделки');
    if (!mayAssignOwner(req, owner)) return fail(res, 403, ownerDeniedText(req));
    if (stageKind(stage) === 'lost' && !realReason(reason)) return fail(res, 400, LOSS_REASON_REQUIRED);
    const r = db.transaction(() => {
      const created = db
        .prepare(
          'INSERT INTO deals (name,stage_id,contact_id,company_id,owner_id,price,source,tags,description,loss_reason) VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          value(req.body.name, 255) || dealNumberName(nextDealNumber()),
          stage,
          contact,
          company,
          owner,
          money,
          value(req.body.source, 255),
          value(req.body.tags, 1000),
          value(req.body.description, 10000),
          stageKind(stage) === 'lost' ? reason : '',
        );
      if (contact)
        db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(
          created.lastInsertRowid,
          contact,
        );
      event(created.lastInsertRowid, req.user.id, 'Сделка создана');
      runStageAutomation(created.lastInsertRowid, stage, owner, req.user.id);
      return created;
    })();
    res.status(201).json({ id: r.lastInsertRowid });
  });
  // today CRM: место карточки в столбце после переноса мышкой; дату изменения сделки не трогает
  app.put('/api/deals/:id/position', need('deals.edit'), (req, res) => {
    const id = int(req.params.id),
      position = Number(req.body?.board_position);
    if (!seeDeal(req, id)) return fail(res, 404, 'Сделка не найдена');
    if (!Number.isFinite(position) || Math.abs(position) > 1e12) return fail(res, 400, 'Неверное место карточки');
    const tracker = undo.start(translate(langOf(req), 'Сделка перенесена')).watch('deals', [id]);
    db.prepare('UPDATE deals SET board_position=? WHERE id=?').run(position, id);
    res.json({ ok: true, board_position: position, undo: tracker.finish(req.user.id) });
  });
  app.patch('/api/deals/:id', need('deals.edit'), (req, res) => {
    const id = int(req.params.id),
      old = db.prepare('SELECT * FROM deals WHERE id=?').get(id);
    if (old === undefined) return fail(res, 404, 'Сделка не найдена');
    const x = { ...old, ...req.body },
      stage = int(x.stage_id),
      contact = int(x.contact_id),
      company = int(x.company_id),
      owner = int(x.owner_id),
      money = priceValue(x.price),
      reason = lossReason(x.loss_reason);
    // этап невидимой воронки — как несуществующий
    if (!seeStage(req, stage)) return fail(res, 400, 'Этап не найден');
    if (
      (x.name != null && typeof x.name !== 'string') ||
      money === null ||
      reason === null ||
      // новый контакт или компания: невидимые — как несуществующие
      (contact && contact !== old.contact_id && !entityAllowed(req, 'contact', contact)) ||
      (company && company !== old.company_id && !entityAllowed(req, 'company', company)) ||
      (owner && !activeUserExists(owner, old.owner_id))
    )
      return fail(res, 400, 'Проверьте данные сделки');
    // ответственного ставят в пределах охвата роли; кто уже стоит в сделке, тот остаётся
    if ((owner || null) !== (old.owner_id || null) && !(owner ? mayAssignOwner(req, owner) : mayClearOwner(req)))
      return fail(res, 403, ownerDeniedText(req));
    const savedReason =
      stageKind(stage) === 'lost' ? (stage !== old.stage_id && req.body.loss_reason === undefined ? '' : reason) : '';
    // в «Закрыто и не реализовано» — только с причиной; у старых сделок без причины можно править другие поля
    if (
      stageKind(stage) === 'lost' &&
      !realReason(savedReason) &&
      (stage !== old.stage_id || req.body.loss_reason !== undefined)
    )
      return fail(res, 400, LOSS_REASON_REQUIRED);
    // место на доске — вместе со сменой этапа при переносе карточки: одна запись, одна отмена
    const position = req.body.board_position === undefined ? null : Number(req.body.board_position);
    if (position !== null && (!Number.isFinite(position) || Math.abs(position) > 1e12))
      return fail(res, 400, 'Неверное место карточки');
    const tracker = undo.start('').watch('deals', [id]);
    const saved = {
      // пустое название — номер сделки
      name: value(x.name, 255) || dealNumberName(id),
      stage_id: stage,
      contact_id: contact,
      company_id: company,
      owner_id: owner,
      price: money,
      source: value(x.source, 255),
      tags: value(x.tags, 1000),
      description: value(x.description, 10000),
      loss_reason: savedReason,
    };
    const applyEdit = db.transaction(() => {
      db.prepare(
        'UPDATE deals SET name=?,stage_id=?,contact_id=?,company_id=?,owner_id=?,price=?,source=?,tags=?,description=?,loss_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      ).run(
        saved.name,
        saved.stage_id,
        saved.contact_id,
        saved.company_id,
        saved.owner_id,
        saved.price,
        saved.source,
        saved.tags,
        saved.description,
        saved.loss_reason,
        id,
      );
      if (position !== null) db.prepare('UPDATE deals SET board_position=? WHERE id=?').run(position, id);
      if (contact !== old.contact_id && contact) {
        db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(id, contact);
      } else if (contact !== old.contact_id && old.contact_id) {
        // контакт сняли: связь удаляется, главным становится самый ранний из оставшихся
        db.prepare('DELETE FROM deal_contacts WHERE deal_id=? AND contact_id=?').run(id, old.contact_id);
        const heir = db
          .prepare('SELECT contact_id FROM deal_contacts WHERE deal_id=? ORDER BY created_at,contact_id LIMIT 1')
          .get(id);
        db.prepare('UPDATE deals SET contact_id=? WHERE id=?').run(heir?.contact_id || null, id);
      }
      if (stage !== old.stage_id) {
        const previous = db.prepare('SELECT pipeline_id FROM stages WHERE id=?').get(old.stage_id);
        const current = db
          .prepare(
            'SELECT s.name,s.pipeline_id,p.name pipeline_name FROM stages s JOIN pipelines p ON p.id=s.pipeline_id WHERE s.id=?',
          )
          .get(stage);
        event(
          id,
          req.user.id,
          `Этап изменён: ${current.name}${previous.pipeline_id !== current.pipeline_id ? ` · Перенос в воронку «${current.pipeline_name}»` : ''}${savedReason ? ` · ${savedReason}` : ''}`,
        );
        runStageAutomation(id, stage, owner, req.user.id);
      } else if (savedReason !== old.loss_reason) {
        event(id, req.user.id, `Причина отказа: ${savedReason || 'Без причины'}`);
      }
      logDealChanges(id, req.user.id, old, db.prepare('SELECT * FROM deals WHERE id=?').get(id), req);
    });
    applyEdit();
    // «Отменить» — только для переноса в другой этап; правка полей в карточке отмены не предлагает
    const undoAction =
      stage !== old.stage_id
        ? tracker.finish(req.user.id, translate(langOf(req), 'Сделка перенесена в «{0}»', { 0: stageNameOf(stage) }))
        : null;
    res.json({ ok: true, undo: undoAction });
  });
  app.post('/api/deals/:id/contacts', need('deals.edit'), (req, res) => {
    const dealId = int(req.params.id),
      contactId = int(req.body.contact_id),
      contact = db.prepare('SELECT id,name FROM contacts WHERE id=? AND deleted_at IS NULL').get(contactId);
    if (!contact || !entityAllowed(req, 'contact', contactId)) return fail(res, 400, 'Контакт не найден');
    if (db.prepare('SELECT 1 FROM deal_contacts WHERE deal_id=? AND contact_id=?').get(dealId, contactId))
      return fail(res, 409, 'Контакт уже связан со сделкой');
    db.transaction(() => {
      linkContactToDeal(dealId, contactId);
      const mainContact = db.prepare('SELECT contact_id FROM deals WHERE id=?').get(dealId).contact_id;
      if (!mainContact) setDealContact(dealId, contactId);
      event(dealId, req.user.id, `Контакт добавлен: ${contact.name}`);
    })();
    res.status(201).json({ ok: true });
  });
  app.post('/api/deals/:id/contacts/new', need('deals.edit', 'contacts.create'), (req, res) => {
    const dealId = int(req.params.id);
    if (!liveDeal(dealId)) return fail(res, 404, 'Сделка не найдена');
    // liveDeal отдаёт только id и владельца — компания и основной контакт нужны отдельно
    const deal = db.prepare('SELECT id,company_id,contact_id FROM deals WHERE id=?').get(dealId);
    // Компания нового контакта: по умолчанию — компания сделки; company_id — выбранная
    // существующая; company_name — по названию: такая есть — она, нет — создаётся; company_id: null — без компании.
    // У сделки без компании контакт отдаёт ей свою; attach_company — сделать компанией сделки и при занятой.
    let company = deal.company_id && entityAllowed(req, 'company', deal.company_id) ? deal.company_id : null,
      newCompany = '';
    if (req.body.company_id !== undefined || req.body.company_name !== undefined) {
      const byId = int(req.body.company_id),
        name = value(req.body.company_name, 255);
      if (byId) {
        if (!idExists('companies', byId) || !entityAllowed(req, 'company', byId))
          return fail(res, 400, 'Компания не найдена');
        company = byId;
      } else if (name) {
        const same = companyByName(name);
        if (same && entityAllowed(req, 'company', same.id)) company = same.id;
        else if (!can(req, 'contacts.create')) return fail(res, 403, 'Нет прав создавать компании');
        else {
          company = null;
          newCompany = name;
        }
      } else company = null;
    }
    // свои поля контакта: { id поля: значение }
    const custom = [];
    for (const [fieldId, raw] of Object.entries(req.body.custom || {})) {
      const field = db.prepare("SELECT * FROM custom_fields WHERE id=? AND entity_type='contact'").get(int(fieldId));
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!field || !text) continue;
      // как у PUT /api/custom-fields/:id/values: поле «Только из API» руками и личным ключом не заполняется
      if (field.api_only) return fail(res, 403, API_ONLY_FIELD);
      if (text.length > 1000) return fail(res, 400, 'Значение слишком длинное');
      const error = customValueError(field, text);
      if (error) return fail(res, 400, `${field.name}: ${error}`);
      custom.push([field.id, text]);
    }
    const saved = {
      company_id: company,
      owner_id: req.user.id,
      phone: phoneValue(req.body.phone),
      work_phone: phoneValue(req.body.work_phone),
      email: emailValue(req.body.email),
      position: value(req.body.position, 255),
    };
    const companyTitle =
      newCompany || (company ? db.prepare('SELECT name FROM companies WHERE id=?').get(company)?.name : '');
    // имя и фамилия отдельно: из формы — first_name/last_name, иначе name раскладывает словарь
    const person = personName(req.body);
    saved.name = contactName(
      person?.name,
      saved.phone,
      saved.work_phone,
      saved.email,
      companyTitle,
      saved.position,
      ...custom.map(([, text]) => text),
    );
    if (!saved.name) return fail(res, 400, CONTACT_EMPTY);
    if (!validEmail(saved.email)) return fail(res, 400, EMAIL_ERROR);
    // тот же телефон или почта — 409 с найденным; «Привязать к сделке» (link_duplicate) — найденный в сделку
    const dup = checkNew(req, 'contact', saved);
    if (dup.hit && !dup.force && !dup.link) return sendDuplicate(req, res, 'contact', dup.hit);
    if (dup.link) {
      if (db.prepare('SELECT 1 FROM deal_contacts WHERE deal_id=? AND contact_id=?').get(dealId, dup.hit.id))
        return fail(res, 409, 'Контакт уже связан со сделкой');
      let enriched = false;
      db.transaction(() => {
        linkContactToDeal(dealId, dup.hit.id);
        if (!deal.contact_id) setDealContact(dealId, dup.hit.id);
        event(dealId, req.user.id, 'Добавлен найденный контакт с тем же телефоном или почтой');
        noteLinked('contact', dup.hit.id, dealId, req.user.id);
        if (req.body.enrich === true) enriched = adoptValues(req, 'contact', dup.hit.id, saved, req.user.id);
      })();
      return res.status(201).json({ id: dup.hit.id, deal_id: dealId, linked: true, enriched });
    }
    const id = db.transaction(() => {
      if (newCompany) {
        saved.company_id = db
          .prepare('INSERT INTO companies (name,owner_id) VALUES (?,?)')
          .run(newCompany, req.user.id).lastInsertRowid;
        entityEvent('company', saved.company_id, req.user.id, 'Компания создана');
      }
      const row = db
        .prepare(
          'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id,phone,work_phone,email,position,duplicate_ok) VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          saved.name,
          person ? person.first_name : saved.name,
          person ? person.last_name : '',
          saved.company_id,
          saved.owner_id,
          saved.phone,
          saved.work_phone,
          saved.email,
          saved.position,
          dup.force ? 1 : 0,
        );
      const contactId = Number(row.lastInsertRowid);
      entityEvent('contact', contactId, req.user.id, 'Контакт создан');
      if (dup.force)
        entityEvent('contact', contactId, req.user.id, `Оставлен дублем #${dup.hit.id} по решению администратора`);
      for (const [fieldId, text] of custom)
        db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)').run(
          fieldId,
          contactId,
          text,
        );
      if (
        saved.company_id &&
        saved.company_id !== deal.company_id &&
        (!deal.company_id || req.body.attach_company === true)
      ) {
        db.prepare('UPDATE deals SET company_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(
          saved.company_id,
          dealId,
        );
        const companyName = db.prepare('SELECT name FROM companies WHERE id=?').get(saved.company_id)?.name || '';
        event(dealId, req.user.id, `Компания сделки: ${companyName}`);
      }
      linkContactToDeal(dealId, contactId);
      if (!deal.contact_id) setDealContact(dealId, contactId);
      event(dealId, req.user.id, `Контакт добавлен: ${saved.name}`);
      return contactId;
    })();
    return res.status(201).json({ id, deal_id: dealId });
  });
  app.delete('/api/deals/:id/contacts/:contactId', need('deals.edit'), (req, res) => {
    const dealId = int(req.params.id),
      contactId = int(req.params.contactId);
    if (!entityAllowed(req, 'contact', contactId)) return fail(res, 404, 'Контакт не связан со сделкой');
    const linked = db
      .prepare(
        'SELECT c.name FROM deal_contacts dc JOIN contacts c ON c.id=dc.contact_id WHERE dc.deal_id=? AND dc.contact_id=?',
      )
      .get(dealId, contactId);
    if (!linked) return fail(res, 404, 'Контакт не связан со сделкой');
    db.transaction(() => {
      db.prepare('DELETE FROM deal_contacts WHERE deal_id=? AND contact_id=?').run(dealId, contactId);
      if (db.prepare('SELECT contact_id FROM deals WHERE id=?').get(dealId).contact_id === contactId) {
        const next = db
          .prepare('SELECT contact_id FROM deal_contacts WHERE deal_id=? ORDER BY created_at,contact_id LIMIT 1')
          .get(dealId);
        db.prepare('UPDATE deals SET contact_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(
          next?.contact_id || null,
          dealId,
        );
      }
      // после удаления контакт может стать автору невидимым: тогда в истории — «скрытая запись» (решение 17)
      event(dealId, req.user.id, `Контакт удалён из сделки: ${linkedName(req, 'contact', contactId, linked.name)}`);
    })();
    res.json({ ok: true });
  });
  app.post('/api/deals/:id/communications', need('deals.edit'), (req, res) => {
    const id = int(req.params.id),
      kind = req.body?.kind,
      direction = req.body?.direction,
      subject = value(req.body?.subject, 255),
      body = value(req.body?.body, 10000);
    if (!['call', 'email', 'message'].includes(kind) || !['incoming', 'outgoing'].includes(direction) || !body)
      return fail(res, 400, 'Заполните запись о коммуникации');
    if (subject && kind !== 'email') return fail(res, 400, 'Тема доступна только для письма');
    if (!seeDeal(req, id)) return fail(res, 404, 'Сделка не найдена');
    const important = req.body?.important === true ? 1 : 0;
    const files = attachmentIdsFor(req.body?.attachment_ids, id);
    if (!files) return fail(res, 400, 'Проверьте файлы записи');
    if (files.length && !can(req, 'files.upload')) return fail(res, 403, 'Нет прав на это действие');
    // запись руками — уже прочитана (seen_at): новыми бывают только входящие из подключений
    const insertCommunication = db.prepare(
      'INSERT INTO deal_communications (deal_id,user_id,kind,direction,subject,body,important,attachments_json,seen_at) VALUES (?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)',
    );
    const { lastInsertRowid } = insertCommunication.run(
      id,
      req.user.id,
      kind,
      direction,
      subject,
      body,
      important,
      JSON.stringify(files),
    );
    publishComms({ what: 'new', communication_id: Number(lastInsertRowid), deal_id: id });
    return res.status(201).json({ id: lastInsertRowid });
  });
  // today CRM: отметка «важное» у звонка, письма или сообщения; у звонка ещё «Итог звонка»: текст в body и файлы (скриншот из буфера — вложение сделки) в attachments_json, весь список
  // целиком. У письма и сообщения текст не правится: прежние клиенты присылали body вместе с important, оно молча
  // пропускалось — так и осталось. Без deals.edit — 403 (объявление), невидимая сделка — 404 (слой выше)
  app.patch('/api/deals/:id/communications/:cid', need('deals.edit'), (req, res) => {
    const id = int(req.params.id),
      cid = int(req.params.cid),
      input = req.body && typeof req.body === 'object' ? req.body : {};
    const hasImportant = input.important !== undefined,
      hasBody = input.body !== undefined,
      hasFiles = input.attachment_ids !== undefined;
    if (hasImportant && typeof input.important !== 'boolean')
      return fail(res, 400, 'Укажите important: true или false');
    if (!seeDeal(req, id)) return fail(res, 404, 'Сделка не найдена');
    const row = db.prepare('SELECT kind,body FROM deal_communications WHERE id=? AND deal_id=?').get(cid, id);
    if (!row) return fail(res, 404, 'Запись не найдена');
    const summary = row.kind === 'call' && (hasBody || hasFiles);
    if (!hasImportant && !summary)
      return fail(res, 400, row.kind === 'call' ? 'Укажите итог звонка' : 'Укажите important: true или false');
    let body = row.body,
      files = null;
    if (summary && hasBody) {
      if (typeof input.body !== 'string' || input.body.trim().length > 10000)
        return fail(res, 400, 'Итог звонка — текст до 10 000 знаков');
      // показанный роли текст со «скрыто» не стирает номер в базе (как «Примечание» контакта)
      const kept = keepHiddenText(req, row.body, input.body.trim());
      if (!kept.ok) return fail(res, 409, HIDDEN_TEXT_ERROR);
      body = kept.text;
    }
    if (summary && hasFiles) {
      files = attachmentIdsFor(input.attachment_ids, id);
      if (!files) return fail(res, 400, 'Проверьте файлы итога звонка');
      if (files.length && !can(req, 'files.upload')) return fail(res, 403, 'Нет прав на это действие');
    }
    db.transaction(() => {
      if (hasImportant)
        db.prepare('UPDATE deal_communications SET important=? WHERE id=?').run(input.important ? 1 : 0, cid);
      if (summary) {
        db.prepare(
          'UPDATE deal_communications SET body=?,attachments_json=COALESCE(?,attachments_json) WHERE id=?',
        ).run(body, files && JSON.stringify(files), cid);
        event(id, req.user.id, 'Итог звонка записан');
      }
    })();
    if (summary) publishComms({ what: 'status', communication_id: cid, deal_id: id });
    res.json({ ok: true, ...(hasImportant ? { important: input.important } : {}) });
  });
  app.post('/api/deals/:id/notes', need('notes.create'), (req, res) => {
    const id = int(req.params.id);
    const files = attachmentIdsFor(req.body.attachment_ids, id);
    if (!files) return fail(res, 400, 'Проверьте файлы примечания');
    if (files.length && !can(req, 'files.upload')) return fail(res, 403, 'Нет прав на это действие');
    // примечание из одних файлов, без текста, — можно; пустое без файлов — нет
    const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
    if (body.length > 10000) return fail(res, 400, 'Слишком длинное примечание');
    if (!body && !files.length) return fail(res, 400, 'Введите примечание или прикрепите файл');
    const r = db
      .prepare('INSERT INTO notes (deal_id,user_id,body,attachments_json) VALUES (?,?,?,?)')
      .run(id, req.user.id, body, JSON.stringify(files));
    event(id, req.user.id, 'Добавлена заметка');
    res.status(201).json({ id: r.lastInsertRowid });
  });
  app.patch('/api/deals/:id/notes/:noteId', need('notes.create'), (req, res) => {
    const dealId = int(req.params.id),
      noteId = int(req.params.noteId);
    if (typeof req.body.pinned !== 'boolean') return fail(res, 400, 'Укажите, нужно ли закрепить примечание');
    const current = db.prepare('SELECT id,pinned FROM notes WHERE id=? AND deal_id=?').get(noteId, dealId);
    if (!current) return fail(res, 404, 'Примечание не найдено');
    const pinned = req.body.pinned ? 1 : 0;
    if (current.pinned !== pinned) {
      db.prepare('UPDATE notes SET pinned=? WHERE id=?').run(pinned, noteId);
      event(dealId, req.user.id, pinned ? 'Примечание закреплено' : 'Примечание откреплено');
    }
    return res.json({ id: noteId, pinned: Boolean(pinned) });
  });
  app.delete('/api/deals/:id', need('deals.delete'), (req, res) => {
    const id = int(req.params.id);
    // причина закрытия из окна удаления в карточке: остаётся у сделки и в журнале
    const reason = value(req.body?.reason, 255);
    // без причины не удаляется ни из карточки, ни через API
    if (!realReason(reason)) return fail(res, 400, DELETE_REASON_REQUIRED);
    const tracker = undo.start(counted(1, 'deal', 'deleted', langOf(req))).watch('deals', [id]);
    const undoAction = db.transaction(() => {
      event(id, req.user.id, `Сделка перемещена в корзину · причина: ${reason}`);
      db.prepare('UPDATE deals SET loss_reason=? WHERE id=?').run(reason, id);
      db.prepare('UPDATE deals SET deleted_at=CURRENT_TIMESTAMP WHERE id=?').run(id);
      return tracker.finish(req.user.id);
    })();
    res.json({ ok: true, undo: undoAction });
  });
}
