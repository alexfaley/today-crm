// today CRM: поиск по CRM — расчёт выдачи (/api/search, server/routes/search.js). Отдельный модуль без core.js, чтобы
// его считал поток поиска (server/search-thread.js) со своим подключением к базе: пока идёт поиск, основной поток
// отвечает остальным (скорость). Основной поток обновляет индекс перед отправкой.
//   query — параметры запроса, vis — видимость сотрудника (visibilityOf из server/access/policy.js, готовая: поток
//   её не пересчитывает, условия строят чистые …For), q — строка поиска (до 120 знаков),
//   sqParsed — необязательный готовый разбор запроса
import { withSearchTypos, searchQuery, searchHitsByType, searchNameSql, searchParams } from './search-index.js';
import { dealSqlFor, entityListSqlFor, entitySqlFor } from './access/policy.js';
import { describeFound } from './search-where.js';
import { maskedNameSql, presentAllWith, searchTypesFor } from './access/present.js';
import { mskDayFrom, mskDayUntil } from './msk-day.js';

// типы строк указателя, нужные запросу (searchTypesFor, без длинных текстов): сделкам — свои, контактов и компаний;
// контактам — свои и компаний; компаниям — свои. Строки данных (телефоны, почты) — только у роли с see.contact_details;
// их находки searchHitsByType кладёт к находкам записи. Эти же типы — у опечаток (маршрут server/routes/search.js)
export const searchTypesOf = (vis, query) => {
  const only = ['deals', 'contacts', 'companies'].includes(query.kind) ? query.kind : '';
  const kinds =
    !only || only === 'deals'
      ? ['deal', 'contact', 'company']
      : only === 'contacts'
        ? ['contact', 'company']
        : ['company'];
  return kinds.flatMap(kind => searchTypesFor(vis, kind, { texts: false }));
};

export function runSearch(db, { query, vis, q, sqParsed }) {
  sqParsed ??= q.length >= 2 ? withSearchTypos(db, searchQuery(q), searchTypesOf(vis, query)) : searchQuery(q);
  // today CRM: страница поиска просит до 50 в группе, быстрое окно (⌘K) — 8 по умолчанию
  const lim = Math.min(50, Math.max(1, Number.parseInt(query.limit, 10) || 8));
  // today CRM: фильтры страницы поиска. Числа — только целые id, статусы — из белого списка.
  const ids = raw =>
    [
      ...new Set(
        String(raw || '')
          .split(',')
          .map(v => Number.parseInt(v, 10))
          .filter(v => Number.isInteger(v) && v > 0),
      ),
    ].slice(0, 200);
  const pipelineIds = ids(query.pipelines),
    ownerIds = ids(query.owners),
    // сделки одной компании: ссылка «8 сделок · 4 открыты» из подсказок поиска
    companyId = ids(query.company)[0] || 0;
  const states = [...new Set(String(query.states || '').split(','))].filter(v => ['active', 'won', 'lost'].includes(v));
  const days = Math.min(3650, Math.max(0, Number.parseInt(query.days, 10) || 0));
  // свои даты (страница поиска): from/to — ГГГГ-ММ-ДД, включительно; можно одну из двух
  const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v)) ? String(v) : '');
  const dateFrom = day(query.from),
    dateTo = day(query.to);
  const hasText = q.length >= 2,
    dealOnly = pipelineIds.length > 0 || states.length > 0 || companyId > 0;
  const browse = query.browse === '1' || dealOnly || ownerIds.length > 0 || days > 0 || !!dateFrom || !!dateTo;
  if (!hasText && !browse)
    return { deals: [], contacts: [], companies: [], totals: { deals: 0, contacts: 0, companies: 0 } };
  const since = days ? ` >= datetime('now','-${days} days')` : '';
  // даты проверены регуляркой выше — подставлять в SQL безопасно
  // дни — московские (server/msk-day.js): границы переведены в UTC, как время в базе
  const range = col =>
    `${dateFrom ? ` AND ${col} >= '${mskDayFrom(dateFrom)}'` : ''}${dateTo ? ` AND ${col} < '${mskDayUntil(dateTo)}'` : ''}`;
  const dealFilter = `${pipelineIds.length ? ` AND s.pipeline_id IN (${pipelineIds.join(',')})` : ''}${states.length ? ` AND s.kind IN (${states.map(v => `'${v}'`).join(',')})` : ''}${companyId ? ` AND d.company_id=${companyId}` : ''}`;
  const ownerIn = alias => (ownerIds.length ? ` AND ${alias}.owner_id IN (${ownerIds.join(',')})` : '');
  // есть сделка под фильтром воронки, этапа или компании: от сделок к контактам и компаниям, а не перебор сделок
  // на каждый контакт (скорость)
  // видимость: сделки — dealSqlFor, компания контакта — построчно (entitySqlFor), списки контактов и компаний —
  // entityListSqlFor (набор номеров при узком охвате). Параметры (@me, @team, @scopePipes) у всех условий общие
  const dealSeen = alias => dealSqlFor(vis, alias);
  const scopeParams = {};
  const used = scope => (Object.assign(scopeParams, scope.params), scope.sql);
  const filteredDeals = `FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL AND ${used(dealSeen('d'))}${dealFilter}`;
  const linkedDeal = (column, link) => (dealOnly ? ` AND ${column} IN (${link})` : '');
  // today CRM: у каждой группы — общее число найденного (totals) и страницы (offset, kind — одна группа),
  // чтобы страница поиска и выбор связи показывали «ещё», а не молча обрезали на 50
  const off = Math.max(0, Number.parseInt(query.offset, 10) || 0);
  const only = ['deals', 'contacts', 'companies'].includes(query.kind) ? query.kind : '';
  const want = group => !only || only === group;
  const totals = {};
  // найденные записи каждого типа — один раз на запрос, дальше списком id (@hit_deal, @hit_contact, @hit_company):
  // одни и те же находки нужны и выдаче, и счётчику, и «почему нашлась» (скорость)
  const hitParams = scopeParams;
  if (hasText) Object.assign(hitParams, searchParams(sqParsed));
  // типы строк указателя, нужные этому запросу (по видимости роли): находки строк данных — в списке записи
  const needed = searchTypesOf(vis, query);
  const hit = type => {
    if (!(`hit_${type}` in hitParams))
      for (const [found, ids] of Object.entries(searchHitsByType(db, needed, sqParsed)))
        hitParams[`hit_${found}`] = JSON.stringify(ids);
    return `SELECT value FROM json_each(@hit_${type})`;
  };
  // то же для составного списка: SQL строится один раз, id — тоже
  const hitList = (name, sql) => {
    if (!(`hit_${name}` in hitParams)) {
      const text = sql();
      hitParams[`hit_${name}`] = JSON.stringify(db.prepare(text).pluck().all(hitParams));
    }
    return `SELECT value FROM json_each(@hit_${name})`;
  };
  // совпавшие в названии контакты и компании идут первыми; остальные — по алфавиту. Алфавит — по имени,
  // как его видит роль (maskedNameSql): имя-почта и имя-телефон у роли без контактных данных — «скрыто», по сырому
  // имени место в выдаче выдавало бы первую букву скрытого
  const nameFirst = (kind, id) => {
    const sql = searchNameSql(kind, sqParsed);
    return sql ? `(${id} IN (${sql})) DESC,` : '';
  };
  // почему сделка нашлась, если не по своему названию: по компании, по контакту (основному или связанному);
  // подсказки поиска пишут это рядом с названием
  // списки контактов и компаний: с текстом поиска строк мало (найденные) — видимость на строку от находок; без текста
  // (просмотр по фильтрам) — набором видимых номеров (entityListSqlFor). У «отдел без Базы» поиск по фамилии строил
  // набор из 43 000 видимых контактов дважды (выдача и счётчик) — 150 из 290 мс
  const listSeen = (kind, alias) => (hasText ? entitySqlFor(vis, kind, alias) : entityListSqlFor(vis, kind, alias));
  const companySeen = alias => `${alias}.deleted_at IS NULL AND ${used(entitySqlFor(vis, 'company', alias))}`;
  // контакт и компания сделки — в выдаче сделок только у видимых сделок (условие dealSeen ниже), а контакт и компания
  // видимой сделки видны всегда (политика: «свои и связанные с видимой сделкой», entitySqlFor). Построчная проверка там
  // лишняя: у «свои без Базы» поиск по фамилии тратил на неё половину времени
  const ofSeenDeal = alias => `${alias}.deleted_at IS NULL`;
  // CROSS JOIN и «+» перед linked.id держат порядок: связи этой сделки, потом проверка контакта по списку находок;
  // иначе SQLite на каждую строку выдачи перебирал весь список найденных контактов (42 000 у «+7 (91»)
  const linkedContacts = `SELECT linked.name FROM deal_contacts dc CROSS JOIN contacts linked ON linked.id=dc.contact_id AND ${ofSeenDeal('linked')}`;
  // сделки, найденные по себе, по видимому контакту (основному или связанному) или по видимой компании: id из
  // индекса и связи по индексам, без перебора всех сделок
  const dealHits = () => `${hit('deal')}
      UNION SELECT hd.id FROM deals hd JOIN contacts hc ON hc.id=hd.contact_id AND ${ofSeenDeal('hc')} WHERE hd.contact_id IN (${hit('contact')})
      UNION SELECT hd.id FROM deals hd JOIN companies hco ON hco.id=hd.company_id AND ${ofSeenDeal('hco')} WHERE hd.company_id IN (${hit('company')})
      UNION SELECT dc.deal_id FROM deal_contacts dc JOIN contacts linked ON linked.id=dc.contact_id AND ${ofSeenDeal('linked')} WHERE dc.contact_id IN (${hit('contact')})`;
  const matchBy = hasText
    ? `,CASE WHEN d.id IN (${hit('deal')}) THEN 'deal' WHEN co.id IN (${hit('company')}) THEN 'company'
        WHEN c.id IN (${hit('contact')}) THEN 'contact' ELSE 'linked' END match_by,
        (${linkedContacts} WHERE dc.deal_id=d.id AND +linked.id IN (${hit('contact')}) LIMIT 1) match_contact`
    : '';
  const dealsSql = columns => `SELECT ${columns}
    FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN users u ON u.id=d.owner_id
    LEFT JOIN contacts c ON c.id=d.contact_id AND ${ofSeenDeal('c')}
    LEFT JOIN companies co ON co.id=d.company_id AND ${ofSeenDeal('co')}
    WHERE d.deleted_at IS NULL AND ${used(dealSeen('d'))}${dealFilter}${ownerIn('d')}${days ? ` AND d.updated_at${since}` : ''}${range('d.updated_at')}
      ${hasText ? `AND d.id IN (${hitList('deals_found', dealHits)})` : ''}
`;
  const dealsArgs = [hitParams];
  const deals = want('deals')
    ? db
        .prepare(
          `${dealsSql(`d.id,d.name,d.price,d.company_id,d.updated_at,p.name pipeline_name,s.name stage_name,s.kind stage_kind,s.color stage_color,c.name contact_name,co.name company_name,u.name owner_name${matchBy}`)}    ORDER BY s.kind<>'active',d.updated_at DESC,d.id DESC LIMIT ${lim} OFFSET ${off}`,
        )
        .all(...dealsArgs)
    : [];
  totals.deals = want('deals') ? db.prepare(dealsSql('COUNT(*) n')).get(...dealsArgs).n : 0;
  // контакт найден по себе или по своей видимой компании
  const contactHits = () => `${hit('contact')}
      UNION SELECT hc.id FROM contacts hc JOIN companies hco ON hco.id=hc.company_id AND ${companySeen('hco')} WHERE hc.company_id IN (${hit('company')})`;
  const contactsSql = !want('contacts')
    ? ''
    : `SELECT c.id,c.name,c.position,c.phone,c.email,co.name company_name FROM contacts c
    LEFT JOIN companies co ON co.id=c.company_id AND ${companySeen('co')}
    WHERE c.deleted_at IS NULL AND ${used(listSeen('contact', 'c'))}${ownerIn('c')}${days ? ` AND c.created_at${since}` : ''}${range('c.created_at')}${linkedDeal('c.id', `SELECT d.contact_id ${filteredDeals} UNION SELECT dc.contact_id FROM deal_contacts dc WHERE dc.deal_id IN (SELECT d.id ${filteredDeals})`)}
      ${hasText ? `AND c.id IN (${contactHits()})` : ''}
`;
  const contactsArgs = [hitParams];
  const contacts = want('contacts')
    ? db
        .prepare(
          `${contactsSql}    ORDER BY ${hasText ? `${nameFirst('contact', 'c.id')} ${maskedNameSql(vis, 'c.name')} COLLATE NOCASE,c.id` : 'c.id DESC'} LIMIT ${lim} OFFSET ${off}`,
        )
        .all(...contactsArgs)
    : [];
  totals.contacts = want('contacts') ? db.prepare(`SELECT COUNT(*) n FROM (${contactsSql})`).get(...contactsArgs).n : 0;
  // у компании — сколько сделок и сколько открыто (видимых этому сотруднику): «8 сделок · 4 открыты». Сделки компании —
  // по её индексу: по индексу владельца SQLite на каждую компанию перебирал все мои сделки (×8 у «свои без Базы»)
  const companyDeals = kind =>
    `(SELECT COUNT(*) FROM deals cd INDEXED BY idx_deals_company_live JOIN stages cs ON cs.id=cd.stage_id WHERE cd.company_id=companies.id AND cd.deleted_at IS NULL AND ${used(dealSeen('cd'))}${kind ? ` AND cs.kind='${kind}'` : ''})`;
  const companiesSql = !want('companies')
    ? ''
    : `SELECT id,name,phone,email,website,${companyDeals('')} deals_total,${companyDeals('active')} deals_open FROM companies
    WHERE deleted_at IS NULL AND ${used(listSeen('company', 'companies'))}${ownerIn('companies')}${days ? ` AND companies.created_at${since}` : ''}${range('companies.created_at')}${linkedDeal('companies.id', `SELECT d.company_id ${filteredDeals}`)}
      ${hasText ? `AND companies.id IN (${hit('company')})` : ''}
`;
  const companiesArgs = [hitParams];
  const companies = want('companies')
    ? db
        .prepare(
          `${companiesSql}    ORDER BY ${hasText ? `${nameFirst('company', 'id')} ${maskedNameSql(vis, 'name')} COLLATE NOCASE,id` : 'id DESC'} LIMIT ${lim} OFFSET ${off}`,
        )
        .all(...companiesArgs)
    : [];
  totals.companies = want('companies')
    ? db.prepare(`SELECT COUNT(*) n FROM (${companiesSql})`).get(...companiesArgs).n
    : 0;
  // выдача без того, что роли не видно (телефоны, почты, имена-телефоны; present.js). Полная видимость — те же массивы
  // «где нашлось» (found): поле и кусок текста, если совпало не название; только у записей этого ответа
  const withFound = (kind, rows) => {
    if (!hasText || !rows.length) return rows;
    const found = describeFound(db, vis, kind, rows, sqParsed);
    return found.size ? rows.map(row => (found.has(row.id) ? { ...row, found: found.get(row.id) } : row)) : rows;
  };
  return {
    deals: presentAllWith(vis, 'deal', withFound('deal', deals)),
    contacts: presentAllWith(vis, 'contact', withFound('contact', contacts)),
    companies: presentAllWith(vis, 'company', withFound('company', companies)),
    totals,
    ...(sqParsed.fuzzy ? { fuzzy: true } : {}),
  };
}
