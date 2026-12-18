// Маршруты: выгрузка и загрузка CSV
import { adoptValues } from '../duplicate-answer.js';
import { findDuplicate } from '../duplicate-guard.js';
import {
  db,
  int,
  fail,
  can,
  entityEvent,
  event,
  entityCsv,
  phoneValue,
  emailValue,
  placedPhone,
  validEmail,
  nameParts,
} from '../core.js';
import { quoteCsvCell, parseCsv, streamCsv } from '../csv.js';
import { need } from '../access/route-access.js';
import {
  dealScopeSql,
  entityListSql,
  entityScopeSql,
  mayAssignOwner,
  mayOwnEntity,
  seeEntity,
  seePipeline,
  visibleEntityIds,
  visibilityOf,
} from '../access/policy.js';
import { presentOwnWith } from '../access/present.js';

const INSERT_COMPANY_BY_NAME = 'INSERT INTO companies (name,owner_id) VALUES (?,?)';
const CSV_TEXT_LIMIT = 900_000;
// загрузка файла с экрана: человеку — что сделать с файлом, а не «пришлите меньше строк»
export const CSV_TOO_BIG = 'Файл больше 900 КБ: разбейте таблицу на части, например по воронкам';
// разбор загруженного CSV: { rows } или { error } с текстом для ответа 400
function readCsvRows(text) {
  let rows;
  try {
    rows = parseCsv(text);
  } catch (error) {
    return { error: error.message };
  }
  if (rows.length < 2) return { error: 'CSV должен содержать заголовок и хотя бы одну строку' };
  return { rows };
}
// номер колонки заголовка для каждого ключа: подходит любое из названий; нет такой колонки — -1
function columnIndex(headerRow, aliases) {
  const header = headerRow.map(cell => cell.trim().toLowerCase());
  return Object.fromEntries(
    Object.entries(aliases).map(([key, names]) => [key, header.findIndex(title => names.includes(title))]),
  );
}
// загрузка: компания и контакт с тем же именем ищутся только среди видимых — невидимая запись не привязывается
// к новой сделке (иначе через загрузку она стала бы видимой)
const visibleByName = req => {
  const company = entityScopeSql(req, 'company', 'co'),
    contact = entityScopeSql(req, 'contact', 'c');
  const getCompany = db.prepare(
    `SELECT co.id FROM companies co WHERE co.deleted_at IS NULL AND ru_lower(co.name)=ru_lower(@name) AND ${company.sql} LIMIT 1`,
  );
  const getContact = db.prepare(
    `SELECT c.id FROM contacts c WHERE c.deleted_at IS NULL AND ru_lower(c.name)=ru_lower(@name) AND c.company_id IS @company AND ${contact.sql} LIMIT 1`,
  );
  return {
    getCompany: { get: name => getCompany.get({ ...company.params, name }) },
    getContact: { get: (name, companyId) => getContact.get({ ...contact.params, name, company: companyId ?? null }) },
  };
};
export default function registerImportExportRoutes(app) {
  app.get('/api/export/deals.csv', need('deals.export'), async (req, res) => {
    const fields = [
      'id',
      'name',
      'stage_name',
      'loss_reason',
      'price',
      'company_name',
      'contact_name',
      'owner_name',
      'source',
      'tags',
      'description',
    ];
    // только поля файла, видимость контакта и компании — как в карточке (dealSelect); полная карточка со счётчиками
    // задач и перепиской на каждую строку стоила втрое дороже (скорость)
    // (контакт и компания видимой сделки видны и без «Базы»: условия те же, что в карточке).
    // NOT INDEXED: пачки идут по номеру сделки, видимость проверяется на строку. По индексу владельца или этапа SQLite
    // собирал все видимые сделки и сортировал их на каждую пачку: отдел — 4,9 с вместо 0,15 с, назначенные воронки —
    // 0,9 с вместо 0,07 с (200 000 сделок, Mac)
    const contactScope = entityScopeSql(req, 'contact', 'c'),
      companyScope = entityScopeSql(req, 'company', 'co'),
      dealScope = dealScopeSql(req, 'd');
    const query = db.prepare(
      `SELECT d.id,d.name,s.name stage_name,d.loss_reason,d.price,co.name company_name,c.name contact_name,u.name owner_name,d.source,d.tags,d.description
      FROM deals d NOT INDEXED JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN users u ON u.id=d.owner_id
      LEFT JOIN contacts c ON c.id=d.contact_id AND c.deleted_at IS NULL AND ${contactScope.sql}
      LEFT JOIN companies co ON co.id=d.company_id AND co.deleted_at IS NULL AND ${companyScope.sql}
      WHERE d.deleted_at IS NULL AND ${dealScope.sql} AND d.id>@after ORDER BY d.id LIMIT @limit`,
    );
    // строка — без того, что роли не видно (имя контакта-телефона; present.js), столбцы те же; строка пачки больше
    // нигде не нужна — правится на месте
    const vis = visibilityOf(req);
    await streamCsv(res, {
      filename: 'deals.csv',
      header: fields,
      batch: (after, limit) =>
        query.all({
          ...contactScope.params,
          ...companyScope.params,
          ...dealScope.params,
          after,
          limit,
        }),
      line: r => {
        const shown = presentOwnWith(vis, 'deal', r);
        return fields.map(f => quoteCsvCell(shown[f])).join(',');
      },
    });
  });
  app.post('/api/import/deals.csv', need('deals.import'), (req, res) => {
    const pid = int(req.body.pipeline_id);
    // невидимая воронка — как несуществующая
    if (!seePipeline(req, pid) || typeof req.body.csv !== 'string') return fail(res, 400, 'Неверный CSV или воронка');
    if (req.body.csv.length > CSV_TEXT_LIMIT) return fail(res, 413, CSV_TOO_BIG);
    const parsed = readCsvRows(req.body.csv);
    if (parsed.error) return fail(res, 400, parsed.error);
    const { rows } = parsed;
    const aliases = {
      // и заголовки выгрузки сделок amoCRM: «Этап сделки», «Бюджет ₽», «Полное имя контакта»
      name: ['name', 'название', 'название сделки', 'сделка'],
      stage: ['stage_name', 'этап', 'этап сделки', 'статус'],
      lossReason: ['loss_reason', 'причина отказа'],
      price: ['price', 'amount', 'бюджет', 'бюджет ₽', 'сумма', 'цена'],
      company: ['company_name', 'компания'],
      contact: ['contact_name', 'контакт', 'полное имя контакта', 'основной контакт'],
      owner: ['owner_name', 'ответственный'],
      source: ['source', 'источник'],
      tags: ['tags', 'теги'],
      description: ['description', 'описание'],
    };
    const index = columnIndex(rows[0], aliases);
    if (index.name < 0) return fail(res, 400, 'В CSV нужна колонка name или «Название сделки»');
    const { getCompany, getContact } = visibleByName(req);
    if (
      index.company >= 0 &&
      !can(req, 'contacts.create') &&
      rows
        .slice(1)
        .some(row => String(row[index.company] || '').trim() && !getCompany.get(String(row[index.company]).trim()))
    )
      return fail(res, 403, 'Нет прав на создание компании');
    if (
      index.contact >= 0 &&
      !can(req, 'contacts.create') &&
      rows.slice(1).some(row => {
        const name = String(row[index.contact] || '').trim();
        if (!name) return false;
        const companyName = index.company < 0 ? '' : String(row[index.company] || '').trim();
        const companyId = companyName ? getCompany.get(companyName)?.id : null;
        return (companyName && !companyId) || !getContact.get(name, companyId);
      })
    )
      return fail(res, 403, 'Нет прав на создание контакта');
    const stages = db.prepare('SELECT id,name,kind FROM stages WHERE pipeline_id=? ORDER BY sort_order').all(pid);
    const stageByName = title => stages.find(item => item.name.toLowerCase() === title.toLowerCase()) || stages[0];
    const insertDeal = db.prepare(
      'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,tags,description,loss_reason) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    const addCompany = db.prepare(INSERT_COMPANY_BY_NAME);
    const addContact = db.prepare(
      'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id) VALUES (?,?,?,?,?)',
    );
    const getOwner = db.prepare('SELECT id FROM users WHERE ru_lower(name)=ru_lower(?) LIMIT 1');
    const imported = db.transaction(() => {
      let count = 0;
      for (const row of rows.slice(1)) {
        const col = key => (index[key] < 0 ? '' : String(row[index[key]] || '').trim());
        const name = col('name').slice(0, 255);
        if (!name) continue;
        const stage = stageByName(col('stage'));
        const rawAmount = col('price')
          .replace(/[\s\u00a0₽]/g, '')
          .replace(',', '.');
        const money = Math.round(Number(rawAmount || 0));
        if (money < 0 || !Number.isSafeInteger(money)) continue;
        // ответственный из файла — если его можно назначить (охват роли, включённый сотрудник), иначе я
        const named = getOwner.get(col('owner'))?.id;
        const owner = named && mayAssignOwner(req, named) ? named : req.user.id;
        // контакт и компания — на того же, если его можно поставить ответственным записи (без «Базы» — только я)
        const entityOwner = mayOwnEntity(req, owner) ? owner : req.user.id;
        let company = null,
          contact = null;
        if (col('company'))
          company =
            getCompany.get(col('company'))?.id ||
            (() => {
              const created = addCompany.run(col('company').slice(0, 255), entityOwner).lastInsertRowid;
              entityEvent('company', created, req.user.id, 'Компания импортирована из CSV');
              return created;
            })();
        if (col('contact'))
          contact =
            getContact.get(col('contact'), company)?.id ||
            (() => {
              const person = nameParts(col('contact').slice(0, 255));
              const created = addContact.run(
                person.name,
                person.first_name,
                person.last_name,
                company,
                entityOwner,
              ).lastInsertRowid;
              entityEvent('contact', created, req.user.id, 'Контакт импортирован из CSV');
              return created;
            })();
        const result = insertDeal.run(
          name,
          stage.id,
          company,
          contact,
          owner,
          money,
          col('source').slice(0, 255),
          col('tags').slice(0, 1000),
          col('description').slice(0, 10000),
          stage.kind === 'lost' ? col('lossReason').slice(0, 120) : '',
        );
        if (contact)
          db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)').run(
            result.lastInsertRowid,
            contact,
          );
        event(result.lastInsertRowid, req.user.id, 'Сделка импортирована из CSV');
        count++;
      }
      return count;
    });
    const count = imported();
    res.json({ imported: count, skipped: rows.length - 1 - count });
  });
  app.get('/api/export/:kind.csv', need('contacts.export'), async (req, res) => {
    const config = entityCsv[req.params.kind];
    if (!config) return fail(res, 404, 'Неизвестный список');
    // только видимые записи; компания контакта — если видна (как в карточке контакта)
    const contacts = req.params.kind === 'contacts',
      kind = contacts ? 'contact' : 'company',
      alias = contacts ? 'c' : 'co',
      companyScope = entityScopeSql(req, 'company', 'co');
    const select = where =>
      contacts
        ? `SELECT c.*,co.name company_name,u.name owner_name FROM contacts c LEFT JOIN companies co ON co.id=c.company_id AND co.deleted_at IS NULL AND ${companyScope.sql} LEFT JOIN users u ON u.id=c.owner_id WHERE c.deleted_at IS NULL AND ${where}`
        : `SELECT co.*,u.name owner_name FROM companies co LEFT JOIN users u ON u.id=co.owner_id WHERE co.deleted_at IS NULL AND ${where}`;
    const base = contacts ? companyScope.params : {};
    // узкая видимость — готовым списком номеров на всю выгрузку, пачка берёт из него свой отрезок по номерам:
    // набор номеров в SQL пересобирался бы в каждой пачке (у «отдел без Базы» 43 000 номеров — 530 мс на выгрузку)
    const ids = visibleEntityIds(req, kind);
    let batch;
    if (ids) {
      const byIds = db.prepare(
        `${select(`${alias}.id IN (SELECT value FROM json_each(@visibleIds))`)} ORDER BY ${alias}.id`,
      );
      const firstAfter = after => {
        let lo = 0,
          hi = ids.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (ids[mid] > after) hi = mid;
          else lo = mid + 1;
        }
        return lo;
      };
      // запись могли удалить после подсчёта номеров — добираем пачку следующими номерами
      batch = (after, limit) => {
        const rows = [];
        for (let i = firstAfter(after); rows.length < limit && i < ids.length;) {
          const chunk = ids.slice(i, i + limit - rows.length);
          i += chunk.length;
          rows.push(...byIds.all({ ...base, visibleIds: JSON.stringify(chunk) }));
        }
        return rows;
      };
    } else {
      const list = entityListSql(req, kind, alias);
      const query = db.prepare(`${select(list.sql)} AND ${alias}.id>@after ORDER BY ${alias}.id LIMIT @limit`);
      batch = (after, limit) => query.all({ ...base, ...list.params, after, limit });
    }
    // строка — без того, что роли не видно (телефоны, почты, примечание; present.js): столбцы те же, значения пусты
    const vis = visibilityOf(req);
    await streamCsv(res, {
      filename: `${req.params.kind}.csv`,
      header: config.fields,
      batch,
      line: row => {
        const shown = presentOwnWith(vis, kind, row);
        return config.fields.map(field => quoteCsvCell(shown[field])).join(',');
      },
    });
  });
  app.post('/api/import/:kind.csv', need('contacts.import'), (req, res) => {
    const config = entityCsv[req.params.kind];
    if (!config) return fail(res, 404, 'Неизвестный список');
    if (typeof req.body.csv !== 'string') return fail(res, 400, 'Неверный CSV');
    if (req.body.csv.length > CSV_TEXT_LIMIT) return fail(res, 413, CSV_TOO_BIG);
    const parsed = readCsvRows(req.body.csv);
    if (parsed.error) return fail(res, 400, parsed.error);
    const { rows } = parsed;
    const index = columnIndex(rows[0], config.aliases);
    if (index.name < 0 && !(index.first_name >= 0))
      return fail(res, 400, 'В CSV нужна колонка name или название записи');
    const { getCompany } = visibleByName(req);
    if (
      req.params.kind === 'contacts' &&
      index.company >= 0 &&
      !can(req, 'contacts.create') &&
      rows
        .slice(1)
        .some(row => String(row[index.company] || '').trim() && !getCompany.get(String(row[index.company]).trim()))
    )
      return fail(res, 403, 'Нет прав на создание компании');
    const addCompany = db.prepare(INSERT_COMPANY_BY_NAME);
    const addContact = db.prepare(
      'INSERT INTO contacts (name,first_name,last_name,company_id,owner_id,position,phone,work_phone,email,email2,email3,notes,tags) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    const addCompanyFull = db.prepare(
      'INSERT INTO companies (name,owner_id,website,phone,email,email2,email3,notes,tags) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    const getOwner = db.prepare('SELECT id FROM users WHERE ru_lower(name)=ru_lower(?) ORDER BY id LIMIT 1');
    // строки, совпавшие с уже заведёнными записями: номера найденных — в ответе
    const matched = [];
    const imported = db.transaction(() => {
      let count = 0;
      for (const row of rows.slice(1)) {
        const col = key => (!(index[key] >= 0) ? '' : String(row[index[key]] || '').trim());
        const name = col('name') || [col('first_name'), col('last_name')].filter(Boolean).join(' ');
        if (!name || name.length > 255) continue;
        const email = col('email'),
          email2 = col('email2'),
          email3 = col('email3').slice(0, 500);
        if (email.length > 254 || email2.length > 254) continue;
        // «Почта 2» и «Почта 3» — по той же маске, что «Почта»; неверную оставляем как в файле
        const maskMail = raw => {
          const mail = emailValue(raw);
          return validEmail(mail) ? mail : raw;
        };
        // ответственный из файла — если его можно поставить (с «Базой» — включённый сотрудник, без неё — только я)
        const named = getOwner.get(col('owner'))?.id;
        const owner = named && mayOwnEntity(req, named) ? named : req.user.id;
        const loadingContacts = req.params.kind === 'contacts';
        if (loadingContacts) {
          const companyName = col('company');
          if (companyName.length > 255) continue;
          const companyId = companyName
            ? getCompany.get(companyName)?.id ||
              (() => {
                const created = addCompany.run(companyName, owner).lastInsertRowid;
                entityEvent('company', created, req.user.id, 'Компания импортирована из CSV');
                return created;
              })()
            : null;
          // телефоны — по маске: есть колонка «Рабочий» — кладём по колонкам, нет — городской номер
          // из «Телефона» уходит в «Рабочий». Почта — строчными без пробелов; неверную оставляем как в файле,
          // чтобы импорт не терял данные (в карточке её не сохранить, пока не исправят)
          const phones =
            index.work_phone >= 0
              ? { phone: phoneValue(col('phone')), work_phone: phoneValue(col('work_phone')) }
              : placedPhone(col('phone').slice(0, 80));
          const mail = emailValue(email);
          // в CSV бывают отдельные колонки «Имя» и «Фамилия» (first_name, last_name), иначе раскладывает словарь
          // «Имя» без «Фамилии» в CSV — имя целиком в name; с «Фамилией» — name идёт в имя
          const first = col('first_name') || (col('last_name') ? col('name') : ''),
            last = col('last_name');
          const person =
            first || last
              ? {
                  first_name: first.slice(0, 120),
                  last_name: last.slice(0, 120),
                  name: [first, last].filter(Boolean).join(' ').slice(0, 255),
                }
              : nameParts(name);
          // тот же телефон или почта уже у контакта — строка дописывается в него, второй не заводится
          const draft = {
            name: person.name,
            company_id: companyId,
            ...phones,
            email: validEmail(mail) ? mail : email,
            email2: maskMail(email2),
            email3: maskMail(email3),
          };
          const found = findDuplicate(db, 'contact', draft);
          if (found) {
            adoptValues(req, 'contact', found.id, draft, req.user.id);
            matched.push(found.id);
            continue;
          }
          const created = addContact.run(
            person.name,
            person.first_name,
            person.last_name,
            companyId,
            owner,
            col('position').slice(0, 255),
            phones.phone,
            phones.work_phone,
            draft.email,
            draft.email2,
            draft.email3,
            col('notes').slice(0, 5000),
            col('tags').slice(0, 1000),
          ).lastInsertRowid;
          entityEvent('contact', created, req.user.id, 'Контакт импортирован из CSV');
        } else {
          const draft = {
            website: col('website').slice(0, 255),
            phone: col('phone').slice(0, 80),
            email,
            email2: maskMail(email2),
            email3: maskMail(email3),
          };
          const found = findDuplicate(db, 'company', draft);
          if (found) {
            adoptValues(req, 'company', found.id, draft, req.user.id);
            matched.push(found.id);
            continue;
          }
          const created = addCompanyFull.run(
            name,
            owner,
            col('website').slice(0, 255),
            col('phone').slice(0, 80),
            email,
            draft.email2,
            draft.email3,
            col('notes').slice(0, 5000),
            col('tags').slice(0, 1000),
          ).lastInsertRowid;
          entityEvent('company', created, req.user.id, 'Компания импортирована из CSV');
        }
        count += 1;
      }
      return count;
    })();
    return res.json({
      imported,
      matched: matched.length,
      // номера — только видимых: номер невидимой записи загрузившему не нужен (связал бы догадки в одного человека)
      matched_ids: [...new Set(matched)].filter(id =>
        seeEntity(req, req.params.kind === 'contacts' ? 'contact' : 'company', id),
      ),
      skipped: rows.length - 1 - imported - matched.length,
    });
  });
}
