// Маршруты: «Неразобранное» и формы заявок
import {
  int,
  value,
  idExists,
  fail,
  db,
  can,
  entityEvent,
  event,
  runStageAutomation,
  publicFormRates,
  duplicates,
  emailValue,
  placedPhone,
  validEmail,
  nameParts,
  activeUserExists,
  withAttachments,
} from '../core.js';
import { need, signedIn, open } from '../access/route-access.js';
import { adoptValues, noteLinked } from '../duplicate-answer.js';
import { findDuplicate } from '../duplicate-guard.js';
import {
  dealScopeSql,
  mayAssignOwner,
  mayContactClient,
  mayMarkCommsSeen,
  mayOwnEntity,
  ownerDeniedText,
  seeEntity,
  seeChatRoom,
  seeLead,
  seePipeline,
} from '../access/policy.js';
import { presentAll } from '../access/present.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { paging, sendPage } from '../paging.js';
import { isReplay } from '../lead-queue.js';
import { inboxQuery } from '../inbox-query.js';
import { leadPeer, moveLeadComms } from '../comms/accept.js';
import { collectComms, publishComms } from '../comms/live.js';
import { markDisplayed } from '../comms/read.js';
import { THREAD } from '../comms/threads.js';
// заявка привязывается к уже заведённым записям так же, как их находит поиск дублей:
// телефон в любом написании, почта без регистра, компания без «ООО» и кавычек
// Компания: сначала по сайту (защита от дублей) — найденная берётся, даже невидимая принимающему
// Иначе по названию среди видимых (название — не дубль, только похожее)
const existingCompany = (req, lead) => {
  if (!lead.company_name) return null;
  const bySite = lead.website ? findDuplicate(db, 'company', { website: lead.website }) : null;
  return bySite?.id ?? duplicates.existing('company', { name: lead.company_name }, id => seeEntity(req, 'company', id));
};
// контакт заявки — по тем же телефону и почте: найденный берётся, даже если принимающий его не
// видит (второй такой база не запишет); дописывается в него только то, что принимающему можно (adoptValues)
// Заявка из звонка или сообщения помнит известный контакт (inbox_leads.contact_id, server/comms/resolve.js): берётся он,
// пока не в корзине, — у контакта из мессенджера телефона и почты может не быть, а номер собеседника может быть другим
const existingContact = lead => {
  if (lead.contact_id) {
    const linked = db.prepare('SELECT id FROM contacts WHERE id=? AND deleted_at IS NULL').pluck().get(lead.contact_id);
    if (linked) return linked;
  }
  if (!lead.email && !lead.phone) return null;
  const placed = placedPhone(lead.phone);
  return (
    findDuplicate(db, 'contact', { phone: placed.phone, work_phone: placed.work_phone, email: emailValue(lead.email) })
      ?.id ?? null
  );
};
// звонки и сообщения заявки: страница в порядке прихода по индексу (inbox_lead_id) — без сортировки во временном B-дереве
export const LEAD_COMMS_PAGE = 100;
export const LEAD_COMMS_COUNT_SQL = 'SELECT COUNT(*) FROM deal_communications WHERE inbox_lead_id=@lead';
export const LEAD_COMMS_SQL = `SELECT c.*,u.name author,l.name link_name,c.peer GLOB 'tg@*.[gs][0-9]*' telegram_group FROM deal_communications c LEFT JOIN users u ON u.id=c.user_id
  LEFT JOIN integration_links l ON l.id=c.integration_id
  WHERE c.inbox_lead_id=@lead ORDER BY c.id LIMIT @limit OFFSET @offset`;
// значок источника у заявки из подключения: первый звонок или канал первого сообщения заявки, одна строка по индексу.
// Принятая заявка свои записи отдала сделке — у неё источник по названию, которое ей дал server/comms/resolve.js
// Звонок — со своим направлением: call-missed (без ответа, красный), call-in, call-out (src/comms-view.js, callIcon)
export const LEAD_COMMS_SOURCE_SQL = `CASE WHEN l.peer_key IS NULL THEN NULL ELSE COALESCE(
  (SELECT CASE WHEN c.kind<>'call' THEN c.channel
      WHEN c.status IN ('missed','busy','failed') THEN 'call-missed'
      WHEN c.direction='incoming' THEN 'call-in' ELSE 'call-out' END
    FROM deal_communications c WHERE c.inbox_lead_id=l.id ORDER BY c.id LIMIT 1),
  CASE WHEN l.title LIKE 'Звонок:%' THEN 'call-in' ELSE 'message' END) END`;
export default function registerInboxRoutes(app) {
  // заявки воронки страницами: вкладка (state), поиск (q) — на сервере, общее число — в X-Total-Count.
  // Отбор — общий двигатель server/inbox-query.js (тот же у /api/v4/leads/unsorted)
  const inboxWhere = req =>
    inboxQuery({ ...req, query: { ...req.query, pipeline_id: int(req.query.pipeline_id) || '' } });
  app.get('/api/inbox', need('section.inbox'), (req, res) => {
    const query = inboxWhere(req);
    if (query.error) return fail(res, 400, query.error);
    const page = paging(req.query, { fallback: 500 }),
      total = db.prepare(`SELECT COUNT(*) n FROM inbox_leads l WHERE ${query.where}`).get(query.params).n;
    // сделка разобранной заявки — номером, только если видна (её могли передать другому): у чужой — null, как в
    // /api/v4/leads/unsorted. Соединение по первичному ключу сделки
    const seen = dealScopeSql(req, 'ld');
    const items = db
      .prepare(
        `SELECT l.*,ld.id deal_id,u.name resolved_by_name,${LEAD_COMMS_SOURCE_SQL} comms_source FROM inbox_leads l LEFT JOIN deals ld ON ld.id=l.deal_id AND ${seen.sql} LEFT JOIN users u ON u.id=l.resolved_by WHERE ${query.where} ORDER BY l.id DESC LIMIT @limit OFFSET @offset`,
      )
      .all({ ...query.params, ...seen.params, ...page });
    // телефон, почта и имена-телефоны заявки — по видимости роли (present.js)
    sendPage(res, presentAll(req, 'lead', items), total, page);
  });
  // звонки и переписка заявки из подключения: строки в порядке
  // прихода, страницей с X-Total-Count, по индексу idx_deal_communications_inbox. Право — раздел «Входящие»,
  // невидимая заявка — 404; переписка и номер — по видимости роли (present.js: без see.notes пусто)
  app.get('/api/chats/:id/communications', need('section.inbox'), (req, res) => {
    const chat = int(req.params.id);
    if (!seeChatRoom(req, chat)) return fail(res, 404, 'Диалог не найден');
    const page = paging(req.query, { fallback: LEAD_COMMS_PAGE });
    const total = db.prepare('SELECT COUNT(*) FROM deal_communications WHERE chat_id=?').pluck().get(chat);
    const rows = db
      .prepare(
        `SELECT c.*,u.name author,l.name link_name FROM deal_communications c LEFT JOIN users u ON u.id=c.user_id
      LEFT JOIN integration_links l ON l.id=c.integration_id WHERE c.chat_id=@chat ORDER BY c.id LIMIT @limit OFFSET @offset`,
      )
      .all({ chat, ...page });
    sendPage(res, presentAll(req, 'communication', withAttachments(rows)), total, page);
  });
  app.post('/api/chats/:id/conversations/:thread/seen', need('section.inbox'), (req, res) => {
    const chat = int(req.params.id),
      key = req.params.thread,
      through = req.body?.through_id;
    if (!THREAD.test(key) || !Number.isSafeInteger(through) || through <= 0)
      return fail(res, 400, 'Проверьте ключ переписки и номер сообщения');
    if (!mayContactClient(req) || !mayMarkCommsSeen(req) || !seeChatRoom(req, chat))
      return fail(res, 404, 'Диалог не найден');
    const seen = markDisplayed({ chat, key, through });
    if (!seen) return fail(res, 404, 'Диалог не найден');
    if (seen.count) publishComms({ what: 'seen', communication_id: seen.id, chat_id: chat });
    res.json({ ok: true, seen: seen.count });
  });
  // Только явное действие сотрудника создаёт заявку. Ключ проверяем ещё раз внутри транзакции.
  app.post('/api/chats/:id/lead', need('section.inbox', 'deals.create'), (req, res) => {
    const chat = int(req.params.id);
    if (!seeChatRoom(req, chat)) return fail(res, 404, 'Диалог не найден');
    const lead = db.transaction(() => {
      const room = db
        .prepare('SELECT * FROM chat_rooms WHERE id=? AND conv_key=?')
        .get(chat, String(req.body?.thread || ''));
      if (!room) return null;
      const id = Number(
        db
          .prepare(
            `INSERT INTO inbox_leads(pipeline_id,title,contact_name,source,peer_key,contact_id,created_by)
        VALUES (@pipeline_id,@title,@contact_name,@source,@peer_key,@contact_id,@user)`,
          )
          .run({ ...room, user: req.user.id }).lastInsertRowid,
      );
      db.prepare('UPDATE deal_communications SET chat_id=NULL,inbox_lead_id=? WHERE chat_id=?').run(id, chat);
      db.prepare('DELETE FROM chat_rooms WHERE id=?').run(chat);
      return id;
    })();
    if (!lead) return fail(res, 404, 'Диалог не найден');
    publishComms({ what: 'moved', inbox_lead_id: lead });
    res.status(201).json({ id: lead });
  });
  app.get('/api/inbox/:id/communications', need('section.inbox'), (req, res) => {
    const id = int(req.params.id);
    if (!seeLead(req, { id })) return fail(res, 404, 'Заявка не найдена');
    const page = paging(req.query, { fallback: LEAD_COMMS_PAGE });
    const total = db.prepare(LEAD_COMMS_COUNT_SQL).pluck().get({ lead: id });
    const rows = withAttachments(db.prepare(LEAD_COMMS_SQL).all({ lead: id, ...page }));
    sendPage(res, presentAll(req, 'communication', rows), total, page);
  });
  // В одной заявке могут быть разные собеседники. Граница — последнее показанное сообщение именно этого
  // разговора. Новые строки, пришедшие между загрузкой и отметкой, остаются непрочитанными.
  app.post('/api/inbox/:id/conversations/:thread/seen', need('section.inbox'), (req, res) => {
    const lead = int(req.params.id);
    const key = req.params.thread;
    const through = req.body?.through_id;
    if (!THREAD.test(key) || !Number.isSafeInteger(through) || through <= 0)
      return fail(res, 400, 'Проверьте ключ переписки и номер сообщения');
    if (!mayMarkCommsSeen(req) || !mayContactClient(req) || !seeLead(req, { id: lead }))
      return fail(res, 404, 'Переписка не найдена');
    const seen = markDisplayed({ lead, key, through });
    if (!seen) return fail(res, 404, 'Переписка не найдена');
    if (seen.count) publishComms({ what: 'seen', communication_id: seen.id, inbox_lead_id: lead });
    res.json({ ok: true, seen: seen.count });
  });
  app.post('/api/inbox', need('section.inbox', 'deals.create'), (req, res) => {
    const pid = int(req.body.pipeline_id),
      title = value(req.body.title, 255),
      contactName = value(req.body.contact_name, 255),
      companyName = value(req.body.company_name, 255),
      email = value(req.body.email, 254),
      phone = value(req.body.phone, 80);
    if (
      !seePipeline(req, pid) ||
      !title ||
      (!contactName && !companyName && !email && !phone) ||
      (email && !email.includes('@'))
    )
      return fail(res, 400, 'Проверьте данные заявки');
    const result = db
      .prepare(
        'INSERT INTO inbox_leads (pipeline_id,title,contact_name,company_name,phone,email,website,source,message,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        pid,
        title,
        contactName,
        companyName,
        phone,
        email.toLowerCase(),
        value(req.body.website, 255),
        value(req.body.source, 255) || 'Вручную',
        value(req.body.message, 10000),
        req.user.id,
      );
    res.status(201).json({ id: result.lastInsertRowid });
  });
  app.post('/api/inbox/:id/accept', need('section.inbox', 'deals.create'), (req, res) => {
    const id = int(req.params.id),
      lead = db.prepare('SELECT * FROM inbox_leads WHERE id=?').get(id);
    if (!seeLead(req, lead)) return fail(res, 404, 'Заявка не найдена');
    if (lead.status !== 'pending') return fail(res, 409, 'Заявка уже обработана');
    const stage = int(req.body.stage_id),
      stageRow = db.prepare('SELECT pipeline_id,kind FROM stages WHERE id=?').get(stage),
      owner = int(req.body.owner_id) || req.user.id;
    if (
      !stageRow ||
      stageRow.pipeline_id !== lead.pipeline_id ||
      stageRow.kind !== 'active' ||
      !activeUserExists(owner)
    )
      return fail(res, 400, 'Выберите рабочий этап этой воронки');
    if (!mayAssignOwner(req, owner)) return fail(res, 403, ownerDeniedText(req));
    const foundCompany = existingCompany(req, lead),
      foundContact = existingContact(lead),
      hasContactData = Boolean(lead.contact_name || lead.email || lead.phone || foundContact),
      // заявка из мессенджера без номера и имени (Telegram): контакт заводится по собеседнику, иначе его следующее
      // сообщение снова пришло бы новой заявкой
      peerName = hasContactData ? null : leadPeer(db, id);
    // новые контакт и компания — на ответственного сделки, если его можно поставить ответственным записи (без «Базы» —
    // только себя), иначе на принимающего; так же, как при загрузке CSV
    const entityOwner = mayOwnEntity(req, owner) ? owner : req.user.id;
    if (lead.company_name && !can(req, 'contacts.create') && !foundCompany)
      return fail(res, 403, 'Нет прав на создание компании');
    if ((lead.contact_name || lead.email || lead.phone || peerName) && !can(req, 'contacts.create') && !foundContact)
      return fail(res, 403, 'Нет прав на создание контакта');
    // события переписки (перенос заявки в сделку) — ждущим запросам после транзакции
    const live = collectComms();
    const convertLead = db.transaction(() => {
      let companyId = null,
        contactId = null;
      if (lead.company_name) {
        companyId =
          foundCompany ||
          (() => {
            const created = db
              .prepare('INSERT INTO companies (name,owner_id,website) VALUES (?,?,?)')
              .run(lead.company_name, entityOwner, lead.website).lastInsertRowid;
            entityEvent('company', created, req.user.id, 'Компания создана из входящей заявки');
            return created;
          })();
      }
      if (foundContact || lead.contact_name || lead.email || lead.phone || peerName) {
        contactId =
          foundContact ||
          (() => {
            // телефон по маске и в своё поле, почта строчными; неверная почта остаётся только в заявке
            const placed = placedPhone(lead.phone),
              mail = emailValue(lead.email);
            const label = lead.email || lead.phone || peerName;
            const person = lead.contact_name
              ? nameParts(lead.contact_name)
              : { name: label, first_name: label, last_name: '' };
            const created = db
              .prepare(
                'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id,phone,work_phone,email) VALUES (?,?,?,?,?,?,?,?)',
              )
              .run(
                person.name,
                person.first_name,
                person.last_name,
                companyId,
                entityOwner,
                placed.phone,
                placed.work_phone,
                validEmail(mail) ? mail : '',
              ).lastInsertRowid;
            entityEvent('contact', created, req.user.id, 'Контакт создан из входящей заявки');
            return created;
          })();
      }
      // дописывание — до привязки: только в контакт, который принимающий уже видел (галочки «Дописать» у заявки нет)
      if (foundContact) {
        const placed = placedPhone(lead.phone);
        adoptValues(req, 'contact', foundContact, { ...placed, email: emailValue(lead.email) }, req.user.id);
      }
      const deal = db
        .prepare(
          'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,source,description) VALUES (?,?,?,?,?,?,?)',
        )
        .run(lead.title, stage, companyId, contactId, owner, lead.source, lead.message);
      db.prepare(
        "UPDATE inbox_leads SET status='accepted',deal_id=?,resolved_by=?,resolved_at=CURRENT_TIMESTAMP WHERE id=?",
      ).run(deal.lastInsertRowid, req.user.id, id);
      if (contactId)
        db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(
          deal.lastInsertRowid,
          contactId,
        );
      // найденные записи: в их журнал — привязка (ответственный видит, кто и откуда взял его запись)
      if (foundCompany) noteLinked('company', foundCompany, deal.lastInsertRowid, req.user.id);
      if (foundContact) noteLinked('contact', foundContact, deal.lastInsertRowid, req.user.id);
      event(deal.lastInsertRowid, req.user.id, `Заявка #${id} принята`);
      // звонки и сообщения заявки — в сделку, собеседник мессенджера — за контактом сделки (server/comms/accept.js)
      const moved = moveLeadComms(db, { leadId: id, dealId: deal.lastInsertRowid, contactId }, live);
      if (moved) event(deal.lastInsertRowid, req.user.id, `Перенесено из заявки звонков и сообщений: ${moved}`);
      runStageAutomation(deal.lastInsertRowid, stage, owner, req.user.id);
      return deal.lastInsertRowid;
    });
    const dealId = convertLead();
    live.publish();
    res.json({ ok: true, deal_id: dealId });
  });
  app.post('/api/inbox/:id/reject', need('section.inbox', 'deals.create'), (req, res) => {
    const id = int(req.params.id),
      lead = db.prepare('SELECT id,status,resolved_by FROM inbox_leads WHERE id=?').get(id);
    // невидимая заявка — как несуществующая
    if (!seeLead(req, lead)) return fail(res, 404, 'Заявка не найдена');
    if (lead.status !== 'pending') return fail(res, 409, 'Заявка уже обработана');
    db.prepare("UPDATE inbox_leads SET status='rejected',resolved_by=?,resolved_at=CURRENT_TIMESTAMP WHERE id=?").run(
      req.user.id,
      id,
    );
    res.json({ ok: true });
  });
  app.post('/api/inbox/:id/restore', need('section.inbox', 'deals.create'), (req, res) => {
    const id = int(req.params.id),
      lead = db.prepare('SELECT id,status,resolved_by FROM inbox_leads WHERE id=?').get(id);
    if (!seeLead(req, lead)) return fail(res, 404, 'Заявка не найдена');
    if (lead.status !== 'rejected') return fail(res, 409, 'Можно восстановить только отклонённую заявку');
    db.prepare("UPDATE inbox_leads SET status='pending',resolved_by=NULL,resolved_at=NULL WHERE id=?").run(id);
    res.json({ ok: true });
  });
  // заявка «под подозрением» оказалась настоящей — в «Новые»
  app.post('/api/inbox/:id/not-spam', need('section.inbox', 'deals.create'), (req, res) => {
    const id = int(req.params.id),
      lead = db.prepare('SELECT id,status,suspicious,resolved_by FROM inbox_leads WHERE id=?').get(id);
    if (!seeLead(req, lead)) return fail(res, 404, 'Заявка не найдена');
    if (lead.status !== 'pending' || !lead.suspicious) return fail(res, 409, 'Заявка не под подозрением');
    db.prepare("UPDATE inbox_leads SET suspicious='' WHERE id=?").run(id);
    res.json({ ok: true });
  });
  app.get('/api/pipelines/:id/forms', signedIn, (req, res) => {
    const pid = int(req.params.id);
    // чужая воронка при назначенных воронках — как несуществующая
    if (!seePipeline(req, pid)) return fail(res, 404, 'Воронка не найдена');
    res.json(
      db
        .prepare(
          'SELECT id,pipeline_id,title,token,active,created_at FROM lead_forms WHERE pipeline_id=? ORDER BY id DESC',
        )
        .all(pid),
    );
  });
  app.post('/api/pipelines/:id/forms', need('settings.pipelines'), (req, res) => {
    const pid = int(req.params.id),
      title = value(req.body.title, 120);
    if (!idExists('pipelines', pid)) return fail(res, 404, 'Воронка не найдена');
    if (!title) return fail(res, 400, 'Укажите название формы');
    const token = randomBytes(24).toString('hex');
    const row = db.prepare('INSERT INTO lead_forms (pipeline_id,title,token) VALUES (?,?,?)').run(pid, title, token);
    res.status(201).json({ id: row.lastInsertRowid, pipeline_id: pid, title, token, active: 1 });
  });
  app.patch('/api/forms/:id', need('settings.pipelines'), (req, res) => {
    const id = int(req.params.id),
      form = db.prepare('SELECT * FROM lead_forms WHERE id=?').get(id);
    if (!form) return fail(res, 404, 'Форма не найдена');
    const title = value(req.body.title, 120),
      active = req.body.active;
    if (!title || typeof active !== 'boolean') return fail(res, 400, 'Проверьте настройки формы');
    db.prepare('UPDATE lead_forms SET title=?,active=? WHERE id=?').run(title, active ? 1 : 0, id);
    res.json({ id, title, active: active ? 1 : 0 });
  });
  // Защита формы: форма при открытии получает подписанную отметку времени. Отправка без отметки,
  // быстрее 2 секунд или по отметке старше суток, а ещё сверх 300 заявок в час на форму — не выбрасывается, а уходит
  // во вкладку «Под подозрением» с причиной. Поле-ловушка (website_hidden) — молча отбрасывается.
  const formSecret = () => {
    let secret = db.prepare("SELECT value FROM app_settings WHERE key='form_secret'").get()?.value;
    if (!secret) {
      secret = randomBytes(32).toString('hex');
      db.prepare("INSERT OR IGNORE INTO app_settings (key,value) VALUES ('form_secret',?)").run(secret);
      secret = db.prepare("SELECT value FROM app_settings WHERE key='form_secret'").get().value;
    }
    return secret;
  };
  const sign = (token, ts) => createHmac('sha256', formSecret()).update(`${token}.${ts}`).digest('hex').slice(0, 32);
  const stampAge = (token, stamp) => {
    const [ts, mac] = String(stamp || '').split('.');
    if (!/^\d{13}$/.test(ts || '') || !mac) return null;
    const expected = sign(token, ts);
    if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
    return Date.now() - Number(ts);
  };
  const FORM_HOUR_LIMIT = 300,
    REPEAT_WINDOW = '-10 minutes';
  app.get('/api/public/forms/:token', open('форма заявки'), (req, res) => {
    const form = db.prepare('SELECT title FROM lead_forms WHERE token=? AND active=1').get(req.params.token);
    if (!form) return fail(res, 404, 'Форма не найдена');
    const ts = String(Date.now());
    res.json({ ...form, stamp: `${ts}.${sign(req.params.token, ts)}` });
  });
  app.post('/api/public/forms/:token', open('форма заявки'), (req, res) => {
    const form = db.prepare('SELECT * FROM lead_forms WHERE token=? AND active=1').get(req.params.token);
    if (!form) return fail(res, 404, 'Форма не найдена');
    // возврат заявки из очереди (server/lead-queue.js) уже посчитан в пределе частоты при постановке
    if (!isReplay(req)) {
      const key = req.ip + ':' + form.id,
        now = Date.now(),
        recent = (publicFormRates.get(key) || []).filter(t => now - t < 60000);
      if (recent.length >= 20) return fail(res, 429, 'Слишком много отправок. Повторите позже');
      recent.push(now);
      publicFormRates.set(key, recent);
    }
    if (req.body.website_hidden) return res.status(201).json({ ok: true });
    const contactName = value(req.body.contact_name, 255),
      companyName = value(req.body.company_name, 255),
      phone = value(req.body.phone, 80),
      email = value(req.body.email, 254),
      title = value(req.body.title, 255) || `Заявка: ${form.title}`;
    // заявку с формы сайта принимаем любой, как пришла; от ботов — ловушка, отметка времени, лимит
    // та же заявка (телефон или почта) с той же формы за 10 минут — одна запись, растёт счётчик повторов
    const digits = phone.replace(/\D/g, '');
    const repeat = db
      .prepare(
        `SELECT id FROM inbox_leads WHERE form_id=? AND status='pending' AND created_at>=datetime('now','${REPEAT_WINDOW}')
          AND ((?<>'' AND lower(email)=?) OR (length(?)>=6 AND replace(replace(replace(replace(replace(phone,' ',''),'-',''),'(',''),')',''),'+','') LIKE '%' || ?))
          ORDER BY id DESC LIMIT 1`,
      )
      .get(form.id, email, email.toLowerCase(), digits, digits.slice(-10));
    if (repeat) {
      db.prepare('UPDATE inbox_leads SET repeats=repeats+1,last_repeat_at=CURRENT_TIMESTAMP WHERE id=?').run(repeat.id);
      return res.status(201).json({ ok: true, id: repeat.id });
    }
    const reasons = [];
    const age = stampAge(req.params.token, req.body.stamp);
    if (age === null) reasons.push('без отметки формы');
    else if (age < 2000) reasons.push('заполнена быстрее 2 секунд');
    else if (age > 86400000) reasons.push('форма открыта больше суток назад');
    const lastHour = db
      .prepare("SELECT COUNT(*) n FROM inbox_leads WHERE form_id=? AND created_at>=datetime('now','-1 hour')")
      .get(form.id).n;
    if (lastHour >= FORM_HOUR_LIMIT) reasons.push(`больше ${FORM_HOUR_LIMIT} заявок с формы за час`);
    const result = db
      .prepare(
        'INSERT INTO inbox_leads (pipeline_id,title,contact_name,company_name,phone,email,website,source,message,form_id,suspicious) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        form.pipeline_id,
        title,
        contactName,
        companyName,
        phone,
        email.toLowerCase(),
        value(req.body.website, 255),
        `Форма: ${form.title}`.slice(0, 255),
        value(req.body.message, 10000),
        form.id,
        reasons.join('; '),
      );
    res.status(201).json({ ok: true, id: result.lastInsertRowid });
  });
}
