// Маршруты: контакты, компании, их примечания и корзина
import { activityPage, sendActivity } from '../activity-page.js';
import { paging, sendPage } from '../paging.js';
import { entityQuery } from '../entity-query.js';
import {
  value,
  int,
  phoneValue,
  emailValue,
  emailListValue,
  validEmailList,
  companyByName,
  contactName,
  personName,
  CONTACT_EMPTY,
  validEmail,
  EMAIL_ERROR,
  fail,
  db,
  entityAllowed,
  dealSelect,
  dealSelectParams,
  customFieldsFor,
  attachmentsFor,
  required,
  entityEvent,
  logEntityChanges,
  customTables,
  undo,
  activeUserExists,
} from '../core.js';
import { isDuplicateError } from '../duplicates.js';
import { DUPLICATE_TEXT, checkEdit, checkNew, sendDuplicate } from '../duplicate-answer.js';
import { findDuplicate, forcedWrite, innOf } from '../duplicate-guard.js';
import { counted, langOf } from '../undo.js';
import { need, signedIn } from '../access/route-access.js';
import {
  dealScopeSql,
  entityListSql,
  entityOwnerDeniedText,
  entityScopeSql,
  mayPlaceEntityOwner,
  seeEntity,
  taskScopeSql,
  visibilityOf,
} from '../access/policy.js';
import {
  HIDDEN_TEXT_ERROR,
  dropHidden,
  keepHiddenText,
  present,
  presentAll,
  presentPage,
  presentWith,
  searchNameSql,
} from '../access/present.js';
import { checklistCountsSql } from '../task-checklist.js';
import { contactChats } from '../comms/chat.js';

// тело правки с полем «Примечание», где скрытые от роли телефоны и почты (present.js, keepHiddenText): тот же
// показанный текст — прежний; null — правка рядом со «скрыто», отказ 409
function keptNotes(req, old, body) {
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'notes')) return body;
  const notes = keepHiddenText(req, old.notes, body.notes);
  if (!notes.ok) return null;
  return notes.text === body.notes ? body : { ...body, notes: notes.text };
}

// видимые компании в соединении: чужая компания видимого контакта не выдаёт ни названия, ни номера (поле company_id
// ответа берётся из соединения, co.id: у невидимой компании — null)
const companyJoin = (req, alias = 'co') => {
  const scope = entityScopeSql(req, 'company', alias);
  return {
    on: `LEFT JOIN companies ${alias} ON ${alias}.id=c.company_id AND ${alias}.deleted_at IS NULL AND ${scope.sql}`,
    params: scope.params,
  };
};
// сделки записи для карточки: только видимые (dealScopeSql), счётчики задач — по политике (dealSelect)
const dealsOfEntity = (req, link, id) => {
  const scope = dealScopeSql(req, 'd');
  return db
    .prepare(`${dealSelect(req)} WHERE ${link} AND d.deleted_at IS NULL AND ${scope.sql} ORDER BY d.id DESC`)
    .all({ ...scope.params, ...dealSelectParams(req), id });
};
// задачи записи для карточки: только видимые; сделка задачи — в ответе, если сама видима
const tasksOfEntity = (req, link, order, id) => {
  const task = taskScopeSql(req, 't'),
    deal = dealScopeSql(req, 'd'),
    contact = entityScopeSql(req, 'contact', 'vc'),
    company = entityScopeSql(req, 'company', 'vco');
  return db
    .prepare(
      `SELECT t.*,d.id deal_id,vc.id contact_id,vco.id company_id,d.name deal_name,u.name owner_name,${checklistCountsSql('t')} FROM tasks t LEFT JOIN deals d ON d.id=t.deal_id AND d.deleted_at IS NULL AND ${deal.sql} LEFT JOIN contacts vc ON vc.id=t.contact_id AND vc.deleted_at IS NULL AND ${contact.sql} LEFT JOIN companies vco ON vco.id=t.company_id AND vco.deleted_at IS NULL AND ${company.sql} LEFT JOIN users u ON u.id=t.owner_id WHERE t.deleted_at IS NULL AND (${link}) AND (t.deal_id IS NULL OR NOT EXISTS(SELECT 1 FROM deals x WHERE x.id=t.deal_id AND x.deleted_at IS NOT NULL)) AND ${task.sql} ORDER BY ${order}`,
    )
    .all({ ...deal.params, ...contact.params, ...company.params, ...task.params, id });
};
// таблица и вид записи (для проверок видимости и журнала) в обе стороны
const TABLE_OF_KIND = { contact: 'contacts', company: 'companies' };
const KIND_OF_TABLE = { contacts: 'contact', companies: 'company' };
const idParam = req => int(req.params.id);
// журнал записи: намеренный дубль администратора
const forcedText = (kind, hit) =>
  `${kind === 'contact' ? 'Контакт' : 'Компания'} оставлен${kind === 'contact' ? '' : 'а'} дублем #${hit.id} по решению администратора`;

export default function registerContactsRoutes(app) {
  // список «Контакты и компании»: отбор — общий двигатель server/entity-query.js (тот же у выбора записи и API v4)
  app.get('/api/entity-list', signedIn, (req, res) => {
    const kind = value(req.query.kind, 20),
      page = Number(req.query.page || 1),
      size = Number(req.query.page_size || 50);
    if (
      !['contact', 'company', 'all'].includes(kind) ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > 100000 ||
      ![25, 50, 100].includes(size)
    )
      return fail(res, 400, 'Проверьте параметры списка');
    const filter = {
      q: req.query.q,
      owner: req.query.owner_id,
      tag: req.query.tag,
      created_from: req.query.created_from,
      created_to: req.query.created_to,
      preset: req.query.preset,
    };
    const contactQ = entityQuery('contact', { ...req, query: filter }),
      companyQ = entityQuery('company', { ...req, query: filter });
    if (contactQ.error || companyQ.error) return fail(res, 400, 'Проверьте параметры списка');
    // параметры двух веток различаются только условиями, поэтому у компании — свои имена
    const companyParams = Object.fromEntries(Object.entries(companyQ.params).map(([k, v]) => [`k_${k}`, v]));
    const companyWhere = companyQ.where.replace(/@(\w+)/g, '@k_$1');
    const coJoin = companyJoin(req);
    const contacts = `SELECT c.id,c.name,co.id company_id,COALESCE(co.name,'') company_name,c.owner_id,COALESCE(u.name,'') owner_name,c.phone || CASE WHEN c.phone<>'' AND c.work_phone<>'' THEN ', ' ELSE '' END || c.work_phone phone,c.email,'' website,c.position,c.tags,c.created_at,(SELECT json_group_object(v.field_id,v.value) FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='contact' WHERE v.entity_id=c.id) custom_values,'contact' _kind FROM contacts c ${coJoin.on} LEFT JOIN users u ON u.id=c.owner_id WHERE ${contactQ.where}`;
    const companies = `SELECT co.id,co.name,NULL company_id,'' company_name,co.owner_id,COALESCE(u.name,'') owner_name,co.phone,co.email,co.website,'' position,co.tags,co.created_at,(SELECT json_group_object(v.field_id,v.value) FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id AND f.entity_type='company' WHERE v.entity_id=co.id) custom_values,'company' _kind FROM companies co LEFT JOIN users u ON u.id=co.owner_id WHERE ${companyWhere}`;
    let sql = `${contacts} UNION ALL ${companies}`;
    if (kind === 'contact') sql = contacts;
    else if (kind === 'company') sql = companies;
    const params =
      kind === 'contact'
        ? { ...contactQ.params, ...coJoin.params }
        : kind === 'company'
          ? { ...companyParams, me: req.user.id }
          : { ...contactQ.params, ...coJoin.params, ...companyParams };
    const total = db.prepare(`SELECT COUNT(*) n FROM (${sql})`).get(params).n;
    const items = db
      .prepare(`SELECT * FROM (${sql}) ORDER BY created_at DESC,id DESC LIMIT @limit OFFSET @offset`)
      .all({ ...params, limit: size, offset: (page - 1) * size });
    // строка списка — контакт или компания по _kind: телефоны, почты и мессенджеры по видимости роли
    const vis = visibilityOf(req);
    res.json({
      items: items.map(item => presentWith(vis, item._kind, item)),
      total,
      page,
      page_size: size,
      pages: Math.max(1, Math.ceil(total / size)),
    });
  });
  // теги контактов и компаний с числом записей для фильтра списков
  app.get('/api/entity-tags', signedIn, (req, res) => {
    const kind = value(req.query.kind, 20);
    if (!['contact', 'company', 'all'].includes(kind)) return fail(res, 400, 'Проверьте тип списка');
    const tables = kind === 'all' ? Object.values(TABLE_OF_KIND) : [TABLE_OF_KIND[kind]];
    const counts = new Map();
    for (const table of tables) {
      const visible = entityListSql(req, KIND_OF_TABLE[table], 'e');
      for (const row of db
        .prepare(`SELECT e.tags FROM ${table} e WHERE e.deleted_at IS NULL AND e.tags<>'' AND ${visible.sql}`)
        .all(visible.params))
        for (const tag of String(row.tags)
          .split(',')
          .map(item => item.trim())
          .filter(Boolean)) {
          const key = tag.toLocaleLowerCase('ru-RU');
          const previous = counts.get(key);
          counts.set(key, { tag: previous?.tag || tag, count: (previous?.count || 0) + 1 });
        }
    }
    // поиск по тегам (q) и страницы — здесь: в фильтре видно первые 100 по частоте, остальные находятся поиском
    const q = value(req.query.q, 120).trim().toLocaleLowerCase('ru-RU'),
      page = paging(req.query, { fallback: 100 });
    const all = [...counts.entries()]
      .filter(([key]) => !q || key.includes(q))
      .map(([, item]) => item)
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'ru'));
    sendPage(res, all.slice(page.offset, page.offset + page.limit), all.length, page);
  });
  // today CRM: выбор и поиск компании — по названию, телефону, почте, сайту, тегам и своим полям, постранично,
  // с общим числом найденного (X-Total-Count). ids=1,2,3 — конкретные компании (например, текущая в поле).
  app.get('/api/companies', signedIn, (req, res) => {
    const q = value(req.query.q, 120),
      page = paging(req.query);
    const query = entityQuery('company', { ...req, query: { q, ids: req.query.ids } });
    const total = db.prepare(`SELECT COUNT(*) n FROM companies co WHERE ${query.where}`).get(query.params).n;
    const items = db
      .prepare(
        `SELECT co.*,u.name owner_name FROM companies co LEFT JOIN users u ON u.id=co.owner_id WHERE ${query.where}
         ORDER BY ${q ? `starts_search(${searchNameSql(req, 'co.name')},@q) DESC,${searchNameSql(req, 'co.name')} COLLATE NOCASE,` : ''}co.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...query.params, ...page });
    sendPage(res, presentAll(req, 'company', items), total, page);
  });
  app.get('/api/companies/:id/activity', signedIn, (req, res) => {
    const id = int(req.params.id);
    if (
      !entityAllowed(req, 'company', id) ||
      !db.prepare('SELECT 1 FROM companies WHERE id=? AND deleted_at IS NULL').get(id)
    )
      return fail(res, 404, 'Компания не найдена');
    sendActivity(res, presentPage(visibilityOf(req), 'activity', activityPage(db, 'company', id, req.query)));
  });
  app.get('/api/companies/:id', signedIn, (req, res) => {
    const id = idParam(req);
    if (!entityAllowed(req, 'company', id)) return fail(res, 404, 'Компания не найдена');
    const company = db
      .prepare(
        'SELECT co.*,u.name owner_name FROM companies co LEFT JOIN users u ON u.id=co.owner_id WHERE co.id=? AND co.deleted_at IS NULL',
      )
      .get(id);
    if (!company) return fail(res, 404, 'Компания не найдена');
    const history = activityPage(db, 'company', id);
    const card = {
      ...company,
      contacts: (() => {
        const scope = entityScopeSql(req, 'contact', 'c');
        return db
          .prepare(
            `SELECT c.* FROM contacts c WHERE c.company_id=@id AND c.deleted_at IS NULL AND ${scope.sql} ORDER BY c.id DESC`,
          )
          .all({ ...scope.params, id });
      })(),
      deals: dealsOfEntity(req, 'd.company_id=@id', id),
      tasks: tasksOfEntity(
        req,
        't.company_id=@id OR d.company_id=@id',
        't.completed_at IS NOT NULL,t.due_at,t.id DESC',
        id,
      ),
      activity: history.items,
      activity_total: history.total,
      timeline_notes: db
        .prepare(
          "SELECT n.*,u.name author FROM entity_notes n LEFT JOIN users u ON u.id=n.user_id WHERE n.entity_type='company' AND n.entity_id=? ORDER BY n.id DESC",
        )
        .all(id),
      custom_fields: customFieldsFor('company', id),
      attachments: attachmentsFor('company', id),
    };
    res.json(present(req, 'company', card));
  });
  app.post('/api/companies', need('contacts.create'), (req, res) => {
    const nameGiven = required(req.body.name);
    if (!nameGiven) return fail(res, 400, 'Укажите компанию');
    // reuse: та же компания без учёта регистра уже есть — отдаём её, новую не заводим
    // («+ Создать компанию» в поле «Компания» сделки)
    if (req.body.reuse === true) {
      const same = companyByName(req.body.name);
      if (same && entityAllowed(req, 'company', same.id))
        return res.json({ id: same.id, name: same.name, existing: true });
    }
    const owner = int(req.body.owner_id ?? req.user.id);
    if (!activeUserExists(owner)) return fail(res, 400, 'Ответственный не найден');
    if (!mayPlaceEntityOwner(req, owner)) return fail(res, 403, entityOwnerDeniedText());
    const saved = {
      name: req.body.name.trim(),
      owner_id: owner,
      website: value(req.body.website, 255),
      address: value(req.body.address, 500),
      phone: value(req.body.phone, 80),
      email: value(req.body.email, 254),
      email2: value(req.body.email2, 254),
      email3: value(req.body.email3, 500),
      notes: value(req.body.notes, 5000),
      tags: value(req.body.tags, 1000),
    };
    // та же компания (ИНН, телефон, почта, сайт) — 409 с найденной; администратор может «Всё равно создать»
    const dup = checkNew(req, 'company', saved);
    if (dup.hit && !dup.force) return sendDuplicate(req, res, 'company', dup.hit);
    const insertCompany = db.transaction(() => {
      const row = db
        .prepare(
          'INSERT INTO companies (name,owner_id,website,address,phone,email,email2,email3,notes,tags,duplicate_ok) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          saved.name,
          saved.owner_id,
          saved.website,
          saved.address,
          saved.phone,
          saved.email,
          saved.email2,
          saved.email3,
          saved.notes,
          saved.tags,
          dup.force ? 1 : 0,
        );
      entityEvent('company', row.lastInsertRowid, req.user.id, 'Компания создана');
      if (dup.force) entityEvent('company', row.lastInsertRowid, req.user.id, forcedText('company', dup.hit));
      return row.lastInsertRowid;
    });
    const id = insertCompany();
    res.status(201).json({ id, name: saved.name });
  });
  app.patch('/api/companies/:id', need('contacts.edit'), (req, res) => {
    const id = int(req.params.id),
      old = entityAllowed(req, 'company', id)
        ? db.prepare('SELECT * FROM companies WHERE id=? AND deleted_at IS NULL').get(id)
        : null;
    if (!old?.id) return fail(res, 404, 'Компания не найдена');
    // скрытые от роли поля (телефон, почта, примечание) в теле пропускаются: прежние значения остаются
    const body = keptNotes(req, old, dropHidden(req, 'company', req.body, old));
    if (!body) return fail(res, 409, HIDDEN_TEXT_ERROR);
    const x = { ...old, ...body },
      owner = x.owner_id === null ? null : int(x.owner_id);
    if (!required(x.name, 255) || (x.owner_id !== null && !activeUserExists(owner, old.owner_id)))
      return fail(res, 400, 'Проверьте компанию');
    if (!mayPlaceEntityOwner(req, owner, old.owner_id)) return fail(res, 403, entityOwnerDeniedText());
    const saved = {
      name: x.name.trim(),
      owner_id: owner,
      website: value(x.website, 255),
      address: value(x.address, 500),
      phone: value(x.phone, 80),
      email: value(x.email, 254),
      email2: value(x.email2, 254),
      email3: value(x.email3, 500),
      notes: value(x.notes, 5000),
      tags: value(x.tags, 1000),
    };
    const dup = checkEdit(req, 'company', id, old, saved);
    if (dup.hit && !dup.force) return sendDuplicate(req, res, 'company', dup.hit);
    forcedWrite(
      dup.force,
      db.transaction(() => {
        if (dup.force) {
          db.prepare('UPDATE companies SET duplicate_ok=1 WHERE id=?').run(id);
          entityEvent('company', id, req.user.id, forcedText('company', dup.hit));
        }
        db.prepare(
          'UPDATE companies SET name=?,owner_id=?,website=?,address=?,phone=?,email=?,email2=?,email3=?,notes=?,tags=? WHERE id=?',
        ).run(
          saved.name,
          saved.owner_id,
          saved.website,
          saved.address,
          saved.phone,
          saved.email,
          saved.email2,
          saved.email3,
          saved.notes,
          saved.tags,
          id,
        );
        logEntityChanges('company', id, req.user.id, old, saved, req);
      }),
    );
    res.json({ ok: true });
  });
  // today CRM: выбор и поиск контакта — по имени, телефону в любом написании, почте, тегам и своим полям,
  // постранично, с общим числом найденного (X-Total-Count). Раньше отдавались 500 последних, остальных нельзя было выбрать.
  app.get('/api/contacts', signedIn, (req, res) => {
    const q = value(req.query.q, 120),
      page = paging(req.query);
    const query = entityQuery('contact', { ...req, query: { q, ids: req.query.ids } });
    const total = db.prepare(`SELECT COUNT(*) n FROM contacts c WHERE ${query.where}`).get(query.params).n;
    const coJoin = companyJoin(req);
    const items = db
      .prepare(
        `SELECT c.*,co.id company_id,co.name company_name,u.name owner_name FROM contacts c
         ${coJoin.on}
         LEFT JOIN users u ON u.id=c.owner_id WHERE ${query.where}
         ORDER BY ${q ? `starts_search(${searchNameSql(req, 'c.name')},@q) DESC,${searchNameSql(req, 'c.name')} COLLATE NOCASE,` : ''}c.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...query.params, ...coJoin.params, ...page });
    sendPage(res, presentAll(req, 'contact', items), total, page);
  });
  app.get('/api/contacts/:id/activity', signedIn, (req, res) => {
    const id = int(req.params.id);
    if (
      !entityAllowed(req, 'contact', id) ||
      !db.prepare('SELECT 1 FROM contacts WHERE id=? AND deleted_at IS NULL').get(id)
    )
      return fail(res, 404, 'Контакт не найден');
    sendActivity(res, presentPage(visibilityOf(req), 'activity', activityPage(db, 'contact', id, req.query)));
  });
  app.get('/api/contacts/:id', signedIn, (req, res) => {
    const id = idParam(req);
    if (!entityAllowed(req, 'contact', id)) return fail(res, 404, 'Контакт не найден');
    const coJoin = companyJoin(req);
    const contact = db
      .prepare(
        `SELECT c.*,co.id company_id,co.name company_name,u.name owner_name FROM contacts c ${coJoin.on} LEFT JOIN users u ON u.id=c.owner_id WHERE c.id=@id AND c.deleted_at IS NULL`,
      )
      .get({ ...coJoin.params, id });
    if (!contact) return fail(res, 404, 'Контакт не найден');
    const history = activityPage(db, 'contact', id);
    const deals = dealsOfEntity(
      req,
      '(d.contact_id=@id OR EXISTS(SELECT 1 FROM deal_contacts dc WHERE dc.deal_id=d.id AND dc.contact_id=@id))',
      id,
    );
    const card = {
      ...contact,
      deals,
      // значки мессенджеров у телефона: в какой сделке открыть окно чата и сколько новых (без see.notes — null)
      comms_chat: contactChats(
        id,
        deals.map(deal => deal.id),
      ),
      tasks: tasksOfEntity(
        req,
        't.contact_id=@id OR d.contact_id=@id OR EXISTS(SELECT 1 FROM deal_contacts dc WHERE dc.deal_id=d.id AND dc.contact_id=@id)',
        't.id DESC',
        id,
      ),
      activity: history.items,
      activity_total: history.total,
      timeline_notes: db
        .prepare(
          "SELECT n.*,u.name author FROM entity_notes n LEFT JOIN users u ON u.id=n.user_id WHERE n.entity_type='contact' AND n.entity_id=? ORDER BY n.id DESC",
        )
        .all(id),
      custom_fields: customFieldsFor('contact', id),
      attachments: attachmentsFor('contact', id),
    };
    res.json(present(req, 'contact', card));
  });
  app.post('/api/contacts', need('contacts.create'), (req, res) => {
    const company = int(req.body.company_id),
      owner = int(req.body.owner_id ?? req.user.id);
    // невидимая компания — как несуществующая
    if ((company && !entityAllowed(req, 'company', company)) || !activeUserExists(owner))
      return fail(res, 400, 'Проверьте контакт');
    if (!mayPlaceEntityOwner(req, owner)) return fail(res, 403, entityOwnerDeniedText());
    const saved = {
      company_id: company,
      owner_id: owner,
      phone: phoneValue(req.body.phone),
      work_phone: phoneValue(req.body.work_phone),
      email: emailValue(req.body.email),
      email2: emailValue(req.body.email2),
      email3: emailListValue(req.body.email3),
      position: value(req.body.position, 255),
      notes: value(req.body.notes, 5000),
      tags: value(req.body.tags, 1000),
    };
    // хотя бы одно поле контакта; без имени — первое заполненное.
    // Имя и фамилия отдельно: first_name/last_name или name целиком — раскладывает словарь имён
    const person = personName(req.body);
    saved.first_name = person?.first_name || '';
    saved.last_name = person?.last_name || '';
    saved.name = contactName(
      person?.name,
      saved.phone,
      saved.work_phone,
      saved.email,
      company ? db.prepare('SELECT name FROM companies WHERE id=?').get(company)?.name : '',
      saved.position,
    );
    if (!saved.name) return fail(res, 400, CONTACT_EMPTY);
    if (!validEmail(saved.email) || !validEmail(saved.email2) || !validEmailList(saved.email3))
      return fail(res, 400, EMAIL_ERROR);
    // тот же телефон или почта — 409 с найденным контактом; администратор может «Всё равно создать»
    const dup = checkNew(req, 'contact', saved);
    if (dup.hit && !dup.force) return sendDuplicate(req, res, 'contact', dup.hit);
    const id = db.transaction(() => {
      const row = db
        .prepare(
          'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id,phone,work_phone,email,email2,email3,position,notes,tags,duplicate_ok) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          saved.name,
          person ? saved.first_name : saved.name,
          person ? saved.last_name : '',
          saved.company_id,
          saved.owner_id,
          saved.phone,
          saved.work_phone,
          saved.email,
          saved.email2,
          saved.email3,
          saved.position,
          saved.notes,
          saved.tags,
          dup.force ? 1 : 0,
        );
      entityEvent('contact', row.lastInsertRowid, req.user.id, 'Контакт создан');
      if (dup.force) entityEvent('contact', row.lastInsertRowid, req.user.id, forcedText('contact', dup.hit));
      return row.lastInsertRowid;
    })();
    return res.status(201).json({ id });
  });
  app.patch('/api/contacts/:id', need('contacts.edit'), (req, res) => {
    const id = int(req.params.id),
      old = entityAllowed(req, 'contact', id)
        ? db.prepare('SELECT * FROM contacts WHERE id=? AND deleted_at IS NULL').get(id)
        : null;
    if (!old?.id) return fail(res, 404, 'Контакт не найден');
    // скрытые от роли поля (телефоны, почта, примечание) в теле пропускаются: прежние значения остаются
    const body = keptNotes(req, old, dropHidden(req, 'contact', req.body, old));
    if (!body) return fail(res, 409, HIDDEN_TEXT_ERROR);
    // компания, которой читатель не видит (чужая или в корзине), приходит ему пустой (company_id: null): пустое поле
    // в теле правки её не отвязывает — связь остаётся, как у скрытых полей. Номер в теле проверяется как обычно:
    // невидимый — 400, по ответу не подобрать номер скрытой компании
    const keepHidden = !!old.company_id && !int(body.company_id) && !entityAllowed(req, 'company', old.company_id);
    const x = { ...old, ...body, ...(keepHidden ? { company_id: old.company_id } : {}) },
      company = int(x.company_id),
      // имя меняется, только когда прислали name или first_name/last_name
      person = 'name' in body || 'first_name' in body || 'last_name' in body ? personName(body) : null,
      owner = x.owner_id === null ? null : int(x.owner_id);
    if (
      (person === null && ('name' in body || 'first_name' in body || 'last_name' in body)) ||
      // компания контакта (и прежняя, если её прислали): невидимая — как несуществующая
      (company && !keepHidden && !entityAllowed(req, 'company', company)) ||
      (x.owner_id !== null && !activeUserExists(owner, old.owner_id))
    )
      return fail(res, 400, 'Проверьте контакт');
    if (!mayPlaceEntityOwner(req, owner, old.owner_id)) return fail(res, 403, entityOwnerDeniedText());
    // правка имени и фамилии сохраняет порядок слов: «Енютина Анна» остаётся «Фамилия Имя»
    const reversed =
      old.last_name && old.first_name && old.name === `${old.last_name} ${old.first_name}` && 'first_name' in body;
    if (person && reversed) person.name = [person.last_name, person.first_name].filter(Boolean).join(' ');
    const saved = {
      name: person ? person.name : old.name,
      first_name: person ? person.first_name : old.first_name,
      last_name: person ? person.last_name : old.last_name,
      company_id: company,
      owner_id: owner,
      // телефоны и почту приводим к маске, только когда их прислали: старые записи без маски не трогаем
      phone: 'phone' in body ? phoneValue(x.phone) : old.phone,
      work_phone: 'work_phone' in body ? phoneValue(x.work_phone) : old.work_phone,
      email: 'email' in body ? emailValue(x.email) : old.email,
      email2: 'email2' in body ? emailValue(x.email2) : old.email2,
      email3: 'email3' in body ? emailListValue(x.email3) : old.email3,
      position: value(x.position, 255),
      notes: value(x.notes, 5000),
      tags: value(x.tags, 1000),
    };
    if (
      ('email' in body && !validEmail(saved.email)) ||
      ('email2' in body && !validEmail(saved.email2)) ||
      ('email3' in body && !validEmailList(saved.email3))
    )
      return fail(res, 400, EMAIL_ERROR);
    const dup = checkEdit(req, 'contact', id, old, saved);
    if (dup.hit && !dup.force) return sendDuplicate(req, res, 'contact', dup.hit);
    forcedWrite(
      dup.force,
      db.transaction(() => {
        if (dup.force) {
          db.prepare('UPDATE contacts SET duplicate_ok=1 WHERE id=?').run(id);
          entityEvent('contact', id, req.user.id, forcedText('contact', dup.hit));
        }
        db.prepare(
          'UPDATE contacts SET name=?,first_name=?,last_name=?,company_id=?,owner_id=?,phone=?,work_phone=?,email=?,email2=?,email3=?,position=?,notes=?,tags=? WHERE id=?',
        ).run(
          saved.name,
          saved.first_name,
          saved.last_name,
          saved.company_id,
          saved.owner_id,
          saved.phone,
          saved.work_phone,
          saved.email,
          saved.email2,
          saved.email3,
          saved.position,
          saved.notes,
          saved.tags,
          id,
        );
        logEntityChanges('contact', id, req.user.id, old, saved, req);
      }),
    );
    res.json({ ok: true });
  });
  app.post('/api/entity-notes/:entity_type/:id', need('notes.create'), (req, res) => {
    const type = req.params.entity_type,
      id = int(req.params.id);
    if (!['contact', 'company'].includes(type)) return fail(res, 404, 'Маршрут не найден');
    if (!entityAllowed(req, type, id)) return fail(res, 404, 'Запись не найдена');
    if (!required(req.body.body, 10000)) return fail(res, 400, 'Введите заметку');
    const r = db
      .prepare('INSERT INTO entity_notes (entity_type,entity_id,user_id,body) VALUES (?,?,?,?)')
      .run(type, id, req.user.id, req.body.body.trim());
    res.status(201).json({ id: r.lastInsertRowid });
  });

  app.get('/api/trash/entities', signedIn, (req, res) => {
    const kind = value(req.query.kind, 20);
    if (kind !== 'contact' && kind !== 'company') return fail(res, 400, 'Неизвестный тип записи');
    const table = customTables[kind];
    const scope = entityScopeSql(req, kind, 'e'),
      where = `e.deleted_at IS NOT NULL AND e.merged_into IS NULL AND ${scope.sql}`,
      page = paging(req.query, { fallback: 500 });
    const total = db.prepare(`SELECT COUNT(*) n FROM ${table} e WHERE ${where}`).get(scope.params).n;
    const items = db
      .prepare(
        `SELECT e.id,e.name,e.deleted_at FROM ${table} e WHERE ${where} ORDER BY e.deleted_at DESC,e.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...scope.params, ...page });
    // имя записи без имени — её телефон или почта: без контактных данных «скрыто» (present.js)
    sendPage(res, presentAll(req, kind, items), total, page);
  });
  Object.entries(KIND_OF_TABLE).forEach(([table, entity]) => {
    app.delete(`/api/${table}/:id`, need('contacts.delete'), (req, res) => {
      const id = idParam(req);
      if (!entityAllowed(req, entity, id)) return fail(res, 404, 'Запись не найдена');
      const tracker = undo.start(counted(1, entity, 'deleted', langOf(req))).watch(table, [id]);
      const result = db
        .prepare(`UPDATE ${table} SET deleted_at=CURRENT_TIMESTAMP WHERE id=? AND deleted_at IS NULL`)
        .run(id);
      if (result.changes === 0) return fail(res, 404, 'Запись не найдена');
      entityEvent(entity, id, req.user.id, 'Запись перемещена в корзину');
      return res.json({ ok: true, undo: tracker.finish(req.user.id) });
    });
    app.post(`/api/${table}/:id/restore`, need('contacts.create'), (req, res) => {
      const id = idParam(req);
      let result = { changes: 0 };
      if (seeEntity(req, entity, id, { withDeleted: true })) {
        try {
          result = db
            .prepare(
              `UPDATE ${table} SET deleted_at=NULL WHERE id=? AND deleted_at IS NOT NULL AND merged_into IS NULL`,
            )
            .run(id);
        } catch (error) {
          // из корзины — та же проверка, что при создании
          if (!isDuplicateError(error)) throw error;
          const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
          const hit = findDuplicate(db, entity, { ...row, inn: innOf(db, entity, id) }, { exceptId: id });
          return hit
            ? sendDuplicate(req, res, entity, hit)
            : fail(res, 409, entity === 'contact' ? DUPLICATE_TEXT.contact : DUPLICATE_TEXT.company);
        }
      }
      if (result.changes === 0) return fail(res, 404, 'Запись не найдена в корзине');
      entityEvent(entity, id, req.user.id, 'Запись восстановлена из корзины');
      return res.json({ ok: true });
    });
  });
}
