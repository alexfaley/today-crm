// Поиск на большой базе (скорость): попадания ищет триграммный индекс FTS5 (search_fts), сделки
// и контакты — по найденным id через индексы, без перебора всех сделок. Ответ /api/search тот же, что у прежнего
// кода (oldSearch ниже — копия маршрута до переделки, поиск перебором строк индекса; порядок контактов и компаний —
// совпавшие в названии первыми (кроме запросов со словом без триграмм), название проверяет words_match на JavaScript, а не строка названия индекса), для разных сотрудников,
// запросов, опечаток, раскладки и фильтров страницы поиска.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// прежний маршрут /api/search (прежний маршрут); searchMatch — перебор строк индекса. Старые помощники
// «только свои» (удалены) — здесь же, с прежним смыслом: сравнение идёт у администратора
// строка записи прежнего вида (до версии 7 указателя): с версии 7 у контакта и компании она — строка данных
// (contact_details, company_details), строка записи — без телефонов и почты
const oldType = type => (['contact', 'company'].includes(type) ? `${type}_details` : type);
const oldRows = (type, searchCond, sq) =>
  `SELECT entity_id FROM search_index WHERE entity_type='${oldType(type)}' AND ${searchCond(sq)}`;
// перебор строк индекса нужных типов: если в списке и строка данных записи, строка записи не нужна (в строке данных
// вся запись)
const scanHits = (types, searchCond, sq) => {
  const list = types.filter(type => !types.includes(`${type}_details`));
  return `SELECT entity_id FROM search_index WHERE entity_type IN (${list.map(t => `'${t}'`).join(',')}) AND ${searchCond(sq)}`;
};
const ALL_TYPES = [
  'contact',
  'company',
  'deal',
  'deal_text',
  'contact_notes',
  'company_notes',
  'note',
  'communication',
  'task',
  'contact_details',
  'company_details',
];

function oldSearch(core, searchCond, searchParams, searchQuery, req, policy, ftsExact) {
  const { value, db, searchIndex } = core;
  const ownDeals = r => !policy.seesAllDeals(r),
    ownContacts = r => !policy.can(r, 'section.base'),
    ownCompanies = ownContacts;
  // строка записи прежнего вида: с версии 7 это строка данных контакта и компании
  const searchMatch = (type, idExpr, sq) => `${idExpr} IN (${oldRows(type, searchCond, sq)})`;
  const q = value(req.query.q, 120);
  // today CRM: страница поиска просит до 50 в группе, быстрое окно (⌘K) — 8 по умолчанию
  const lim = Math.min(50, Math.max(1, Number.parseInt(req.query.limit, 10) || 8));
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
  const pipelineIds = ids(req.query.pipelines),
    ownerIds = ids(req.query.owners),
    // сделки одной компании: ссылка «8 сделок · 4 открыты» из подсказок поиска
    companyId = ids(req.query.company)[0] || 0;
  const states = [...new Set(String(req.query.states || '').split(','))].filter(v =>
    ['active', 'won', 'lost'].includes(v),
  );
  const days = Math.min(3650, Math.max(0, Number.parseInt(req.query.days, 10) || 0));
  // свои даты (страница поиска): from/to — ГГГГ-ММ-ДД, включительно; можно одну из двух
  const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) && !Number.isNaN(Date.parse(v)) ? String(v) : '');
  const dateFrom = day(req.query.from),
    dateTo = day(req.query.to);
  const hasText = q.length >= 2,
    dealOnly = pipelineIds.length > 0 || states.length > 0 || companyId > 0;
  const browse = req.query.browse === '1' || dealOnly || ownerIds.length > 0 || days > 0 || !!dateFrom || !!dateTo;
  if (!hasText && !browse)
    return { deals: [], contacts: [], companies: [], totals: { deals: 0, contacts: 0, companies: 0 } };
  const since = days ? ` >= datetime('now','-${days} days')` : '';
  // даты проверены регуляркой выше — подставлять в SQL безопасно
  const range = col =>
    `${dateFrom ? ` AND ${col} >= '${dateFrom}'` : ''}${dateTo ? ` AND ${col} < date('${dateTo}','+1 day')` : ''}`;
  const dealFilter = `${pipelineIds.length ? ` AND s.pipeline_id IN (${pipelineIds.join(',')})` : ''}${states.length ? ` AND s.kind IN (${states.map(v => `'${v}'`).join(',')})` : ''}${companyId ? ` AND d.company_id=${companyId}` : ''}`;
  const ownerIn = alias => (ownerIds.length ? ` AND ${alias}.owner_id IN (${ownerIds.join(',')})` : '');
  const linkedDeal = link =>
    dealOnly
      ? ` AND EXISTS(SELECT 1 FROM deals d JOIN stages s ON s.id=d.stage_id WHERE d.deleted_at IS NULL${ownDeals(req) ? ` AND d.owner_id=${req.user.id}` : ''} AND ${link}${dealFilter})`
      : '';
  // today CRM: у каждой группы — общее число найденного (totals) и страницы (offset, kind — одна группа),
  // чтобы страница поиска и выбор связи показывали «ещё», а не молча обрезали на 50
  const off = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
  const only = ['deals', 'contacts', 'companies'].includes(req.query.kind) ? req.query.kind : '';
  const want = group => !only || only === group;
  const totals = {};
  searchIndex.refresh();
  // слова в любом порядке; ничего не нашлось во всей базе — похожие слова (опечатки), ответ с fuzzy: true
  const sqParsed = hasText ? searchIndex.withTypos(searchQuery(q)) : searchQuery(q),
    sqParams = { ...searchParams(sqParsed), sqj: JSON.stringify(sqParsed.words) };
  // почему сделка нашлась, если не по своему названию: по компании, по контакту (основному или связанному);
  // подсказки поиска пишут это рядом с названием
  const linkedContacts = `SELECT linked.name FROM deal_contacts dc JOIN contacts linked ON linked.id=dc.contact_id AND linked.deleted_at IS NULL AND (${ownContacts(req) ? 1 : 0}=0 OR linked.owner_id=${req.user.id})`;
  const matchBy = hasText
    ? `,CASE WHEN ${searchMatch('deal', 'd.id', sqParsed)} THEN 'deal' WHEN ${searchMatch('company', 'co.id', sqParsed)} THEN 'company'
        WHEN ${searchMatch('contact', 'c.id', sqParsed)} THEN 'contact' ELSE 'linked' END match_by,
        (${linkedContacts} WHERE dc.deal_id=d.id AND ${searchMatch('contact', 'linked.id', sqParsed)} LIMIT 1) match_contact`
    : '';
  const dealsSql = `SELECT d.id,d.name,d.price,d.company_id,d.updated_at,p.name pipeline_name,s.name stage_name,s.kind stage_kind,s.color stage_color,c.name contact_name,co.name company_name,u.name owner_name${matchBy}
    FROM deals d JOIN stages s ON s.id=d.stage_id JOIN pipelines p ON p.id=s.pipeline_id LEFT JOIN users u ON u.id=d.owner_id
    LEFT JOIN contacts c ON c.id=d.contact_id AND c.deleted_at IS NULL AND (${ownContacts(req) ? 1 : 0}=0 OR c.owner_id=${req.user.id})
    LEFT JOIN companies co ON co.id=d.company_id AND co.deleted_at IS NULL AND (${ownCompanies(req) ? 1 : 0}=0 OR co.owner_id=${req.user.id})
    WHERE d.deleted_at IS NULL AND (?=0 OR d.owner_id=?)${dealFilter}${ownerIn('d')}${days ? ` AND d.updated_at${since}` : ''}${range('d.updated_at')}
      ${
        hasText
          ? `AND (${searchMatch('deal', 'd.id', sqParsed)} OR ${searchMatch('contact', 'c.id', sqParsed)} OR ${searchMatch('company', 'co.id', sqParsed)}
        OR d.id IN (SELECT dc.deal_id FROM deal_contacts dc JOIN contacts linked ON linked.id=dc.contact_id AND linked.deleted_at IS NULL AND (${ownContacts(req) ? 1 : 0}=0 OR linked.owner_id=${req.user.id})
          WHERE ${searchMatch('contact', 'linked.id', sqParsed)}))`
          : ''
      }
`;
  const dealsArgs = [ownDeals(req) ? 1 : 0, req.user.id, sqParams];
  const deals = want('deals')
    ? db
        .prepare(`${dealsSql}    ORDER BY s.kind<>'active',d.updated_at DESC,d.id DESC LIMIT ${lim} OFFSET ${off}`)
        .all(...dealsArgs)
    : [];
  totals.deals = want('deals') ? db.prepare(`SELECT COUNT(*) n FROM (${dealsSql})`).get(...dealsArgs).n : 0;
  const contactsSql = `SELECT c.id,c.name,c.position,c.phone,c.email,co.name company_name FROM contacts c
    LEFT JOIN companies co ON co.id=c.company_id AND co.deleted_at IS NULL AND (${ownCompanies(req) ? 1 : 0}=0 OR co.owner_id=${req.user.id})
    WHERE c.deleted_at IS NULL${ownContacts(req) ? ` AND c.owner_id=${req.user.id}` : ''}${ownerIn('c')}${days ? ` AND c.created_at${since}` : ''}${range('c.created_at')}${linkedDeal('(d.contact_id=c.id OR EXISTS(SELECT 1 FROM deal_contacts dc WHERE dc.deal_id=d.id AND dc.contact_id=c.id))')}
      ${hasText ? `AND (${searchMatch('contact', 'c.id', sqParsed)} OR ${searchMatch('company', 'co.id', sqParsed)})` : ''}
`;
  const contactsArgs = [sqParams];
  const contacts = want('contacts')
    ? db
        .prepare(
          `${contactsSql}    ORDER BY ${hasText ? `${ftsExact(sqParsed) ? '(c.id IN (SELECT n.id FROM contacts n WHERE words_match(n.name,@sqj))) DESC,' : ''}c.name COLLATE NOCASE,c.id` : 'c.id DESC'} LIMIT ${lim} OFFSET ${off}`,
        )
        .all(...contactsArgs)
    : [];
  totals.contacts = want('contacts') ? db.prepare(`SELECT COUNT(*) n FROM (${contactsSql})`).get(...contactsArgs).n : 0;
  // у компании — сколько сделок и сколько открыто (видимых этому сотруднику): «8 сделок · 4 открыты»
  const companyDeals = kind =>
    `(SELECT COUNT(*) FROM deals cd JOIN stages cs ON cs.id=cd.stage_id WHERE cd.company_id=companies.id AND cd.deleted_at IS NULL${ownDeals(req) ? ` AND cd.owner_id=${req.user.id}` : ''}${kind ? ` AND cs.kind='${kind}'` : ''})`;
  const companiesSql = `SELECT id,name,phone,email,website,${companyDeals('')} deals_total,${companyDeals('active')} deals_open FROM companies
    WHERE deleted_at IS NULL${ownCompanies(req) ? ` AND owner_id=${req.user.id}` : ''}${ownerIn('companies')}${days ? ` AND companies.created_at${since}` : ''}${range('companies.created_at')}${linkedDeal('d.company_id=companies.id')}
      ${hasText ? `AND ${searchMatch('company', 'companies.id', sqParsed)}` : ''}
`;
  const companiesArgs = [sqParams];
  const companies = want('companies')
    ? db
        .prepare(
          `${companiesSql}    ORDER BY ${hasText ? `${ftsExact(sqParsed) ? '(id IN (SELECT n.id FROM companies n WHERE words_match(n.name,@sqj))) DESC,' : ''}name COLLATE NOCASE,id` : 'id DESC'} LIMIT ${lim} OFFSET ${off}`,
        )
        .all(...companiesArgs)
    : [];
  totals.companies = want('companies')
    ? db.prepare(`SELECT COUNT(*) n FROM (${companiesSql})`).get(...companiesArgs).n
    : 0;
  return { deals, contacts, companies, totals, ...(sqParsed.fuzzy ? { fuzzy: true } : {}) };
}

test('поиск: тот же ответ, что у прежнего кода, попадания из FTS без перебора', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'today-search-speed-'));
  const path = join(dir, 'crm.db');
  execFileSync(
    process.execPath,
    ['scripts/seed-scale.mjs', path, '--deals', '1500', '--pipelines', '3', '--users', '12'],
    {
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: 'pipe',
    },
  );
  process.env.DATABASE_PATH = path;
  process.env.UPLOAD_DIR = join(dir, 'uploads');
  process.env.NODE_ENV = 'test';
  const { app } = await import('../server/index.js');
  const core = await import('../server/core.js');
  const { searchCond, searchParams, searchQuery, searchHits, searchAnySql, ftsExact } =
    await import('../server/search-index.js');
  const policy = await import('../server/access/policy.js');
  const { searchTypesOf } = await import('../server/search-run.js');
  const { db } = core;
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    // слова из самой базы: компания, фамилия и имя контакта, кусок телефона
    const company = db.prepare('SELECT name FROM companies WHERE id=7').pluck().get();
    const companyWord = company.match(/«([^-]+)-/)[1];
    const [surname, name] = db.prepare('SELECT name FROM contacts WHERE id=11').pluck().get().split(' ');
    const phone = db.prepare("SELECT phone FROM contacts WHERE phone<>'' LIMIT 1").pluck().get();
    const swap = {
      к: 'r',
      е: 't',
      д: 'l',
      р: 'h',
      о: 'j',
      а: 'f',
      н: 'y',
      м: 'v',
      и: 'b',
      л: 'k',
      в: 'd',
      с: 'c',
      т: 'n',
    };
    const queries = [
      companyWord,
      companyWord.slice(0, -1) + 'ы', // опечатка
      [...companyWord.toLowerCase()].map(c => swap[c] ?? c).join(''), // английская раскладка
      surname,
      `${name} ${surname}`,
      surname.slice(0, 2),
      phone.slice(0, 6),
      phone.replace(/\D/g, '').slice(-4),
      'Сделка 12',
      '1234',
      'zzzz',
    ];
    const params = ['', '&limit=50', '&limit=50&offset=8&kind=deals', '&kind=contacts&offset=3'];
    const pipeline = db.prepare('SELECT id FROM pipelines ORDER BY id DESC LIMIT 1').pluck().get();
    // фильтры воронки и этапов у прежнего кода перебирали все сделки на каждый контакт — проверяем их на части запросов
    const slow = new Set([0]);
    let compared = 0,
      checked = 0,
      complete = 0;
    // администратор — тот же ответ, что у прежнего кода. Руководитель отдела (load03), «назначенные воронки» (load04)
    // и «только свои» (load10) теперь видят по видимости роли (у прежнего кода — только свои записи): у них
    // каждая найденная сделка, контакт и компания видны по политике
    for (const n of ['01', '03', '04', '10']) {
      const email = `load${n}@load.test`;
      const r = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'load-test-only' }),
      });
      const cookie = r.headers.get('set-cookie').split(';')[0];
      const user = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      for (const [i, q] of queries.entries())
        for (const extra of slow.has(i)
          ? [...params, '&states=active,won', `&pipelines=${pipeline}`, `&pipelines=${pipeline}&kind=companies`]
          : params) {
          const url = `/search?q=${encodeURIComponent(q)}${extra}`;
          const got = await (await fetch(base + url, { headers: { Cookie: cookie } })).json();
          const query = Object.fromEntries(new URLSearchParams(url.split('?')[1]));
          if (n === '01') {
            const want = oldSearch(core, searchCond, searchParams, searchQuery, { user, query }, policy, ftsExact);
            // «где нашлось» (found) — новое поле ответа, проверяет tests/search-where.test.js
            for (const rows of [got.deals, got.contacts, got.companies]) for (const row of rows) delete row.found;
            assert.deepEqual(got, want, `${email} ${url}`);
            compared += got.totals.deals + got.totals.contacts + got.totals.companies;
            continue;
          }
          const req = { user: { id: user.id } };
          for (const d of got.deals) assert.ok(policy.seeDeal(req, d.id), `${email} ${url}: сделка ${d.id}`);
          for (const c of got.contacts)
            assert.ok(policy.seeEntity(req, 'contact', c.id), `${email} ${url}: контакт ${c.id}`);
          for (const c of got.companies)
            assert.ok(policy.seeEntity(req, 'company', c.id), `${email} ${url}: компания ${c.id}`);
          checked += got.deals.length + got.contacts.length + got.companies.length;
          // полнота: без фильтров страницы найдено ровно столько, сколько даёт прежний перебор строк индекса,
          // ограниченный видимостью роли. Сделка — по себе, по контакту (основному или связанному), по компании
          // (у видимой сделки они видны всегда); контакт — по себе или по своей видимой компании
          if (extra === '' && q.trim().length >= 2) {
            // строки, которые ищет роль: строка данных — только с правом видеть контактные данные
            const types = searchTypesOf(policy.visibilityOf(req), {});
            const sq = core.searchIndex.withTypos(searchQuery(q), types),
              sqp = searchParams(sq);
            const m = (type, id) =>
              `${id} IN (${scanHits(
                types.filter(t => t === type || t === `${type}_details`),
                searchCond,
                sq,
              )})`;
            const deal = policy.dealScopeSql(req, 'd');
            const dealsWant = db
              .prepare(
                `SELECT COUNT(*) FROM deals d LEFT JOIN contacts c ON c.id=d.contact_id AND c.deleted_at IS NULL
                LEFT JOIN companies co ON co.id=d.company_id AND co.deleted_at IS NULL
                WHERE d.deleted_at IS NULL AND ${deal.sql} AND (${m('deal', 'd.id')} OR ${m('contact', 'c.id')} OR ${m('company', 'co.id')}
                  OR d.id IN (SELECT dc.deal_id FROM deal_contacts dc JOIN contacts l ON l.id=dc.contact_id AND l.deleted_at IS NULL
                    WHERE ${m('contact', 'l.id')}))`,
              )
              .pluck()
              .get({ ...deal.params, ...sqp });
            assert.equal(got.totals.deals, dealsWant, `${email} ${url}: все видимые найденные сделки`);
            const contact = policy.entityScopeSql(req, 'contact', 'c'),
              company = policy.entityScopeSql(req, 'company', 'co');
            const contactsWant = db
              .prepare(
                `SELECT COUNT(*) FROM contacts c LEFT JOIN companies co ON co.id=c.company_id AND co.deleted_at IS NULL AND ${company.sql}
                WHERE c.deleted_at IS NULL AND ${contact.sql} AND (${m('contact', 'c.id')} OR ${m('company', 'co.id')})`,
              )
              .pluck()
              .get({ ...contact.params, ...company.params, ...sqp });
            assert.equal(got.totals.contacts, contactsWant, `${email} ${url}: все видимые найденные контакты`);
            const companyRow = policy.entityScopeSql(req, 'company', 'e');
            const companiesWant = db
              .prepare(
                `SELECT COUNT(*) FROM companies e WHERE e.deleted_at IS NULL AND ${companyRow.sql} AND ${m('company', 'e.id')}`,
              )
              .pluck()
              .get({ ...companyRow.params, ...sqp });
            assert.equal(got.totals.companies, companiesWant, `${email} ${url}: все видимые найденные компании`);
            complete += dealsWant + contactsWant + companiesWant;
          }
        }
    }
    assert.ok(compared > 1000, 'запросы должны что-то находить, иначе проверка пустая');
    assert.ok(checked > 100, `сотрудники с узкой видимостью тоже что-то находят: ${checked}`);
    assert.ok(complete > 100, `проверка полноты не пустая: ${complete}`);

    // попадания индекса: через FTS ровно те же, что перебором; план — поиск по FTS, без перебора строк индекса.
    // Все слова от трёх знаков — триграммы точны, строки индекса не читаются вовсе; есть короче — проверка строк
    const email = db.prepare("SELECT email FROM contacts WHERE email<>'' LIMIT 1").pluck().get();
    const hitQueries = [
      ...queries,
      phone,
      `+7 (${phone.replace(/\D/g, '').slice(1, 4)}) ${phone.replace(/\D/g, '').slice(4, 7)}`,
      email.slice(0, 9),
      `${companyWord}-1`,
      `${name} ${surname.slice(0, 2)}`,
      'Сделка 1',
      'опт',
    ];
    for (const q of hitQueries) {
      const sq = core.searchIndex.withTypos(searchQuery(q));
      const p = searchParams(sq);
      for (const types of [
        ['deal'],
        ['contact'],
        ['company'],
        ['contact', 'contact_notes'],
        ['note'],
        ['contact', 'contact_details'],
        ['contact', 'contact_details', 'contact_notes'],
        ['company', 'company_details'],
        ['contact_details'],
      ]) {
        const scan = db
          .prepare(`SELECT DISTINCT entity_id FROM (${scanHits(types, searchCond, sq)}) ORDER BY 1`)
          .pluck()
          .all(p);
        const fts = db
          .prepare(`SELECT DISTINCT entity_id FROM (${searchHits(types, sq)}) ORDER BY 1`)
          .pluck()
          .all(p);
        assert.deepEqual(fts, scan, `${q} ${types}`);
      }
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${searchHits(['deal'], sq)}`)
        .all(p)
        .map(r => r.detail)
        .join(' | ');
      if (sq.words.every(v => v.every(w => [...w].length >= 3))) {
        assert.match(plan, /SCAN search_fts VIRTUAL TABLE/, `${q}: ${plan}`);
        assert.doesNotMatch(plan, /search_index/, `${q}: триграммы точны, строки индекса читать не нужно: ${plan}`);
      }
      // «нашлось ли хоть что-то» (перед опечатками): ответ как у перебора; идёт от триграмм и останавливается на первой
      // находке, без списка всех кандидатов (у «Сделка» их 200 000 — 0,4 с на каждый поиск)
      // весь индекс (строка записи со строкой данных — ищется строка данных) и типы без строк данных
      for (const types of [ALL_TYPES, ['deal', 'contact', 'company']]) {
        const any = !!db.prepare(searchAnySql(sq, types)).get(p);
        const anyScan = !!db.prepare(`SELECT 1 FROM (${scanHits(types, searchCond, sq)}) LIMIT 1`).get(p);
        assert.equal(any, anyScan, `${q} ${types}`);
      }
      const anyPlan = db
        .prepare(`EXPLAIN QUERY PLAN ${searchAnySql(sq, ['deal', 'contact', 'company'])}`)
        .all(p)
        .map(r => r.detail)
        .join(' | ');
      if (sq.words.every(v => v.every(w => [...w].length >= 3))) {
        assert.match(anyPlan, /^SCAN f VIRTUAL TABLE/, `${q}: ${anyPlan}`);
        assert.doesNotMatch(anyPlan, /LIST SUBQUERY|TEMP B-TREE/, `${q}: ${anyPlan}`);
      }
    }

    // индекс FTS следует за правками: новое название находится, старое — нет, удалённая сделка пропадает
    const deal = db.prepare('SELECT id FROM deals WHERE deleted_at IS NULL LIMIT 1').pluck().get();
    db.prepare("UPDATE deals SET name='Ромашкоцвет плюс' WHERE id=?").run(deal);
    core.searchIndex.refresh();
    const hits = text => {
      const sq = searchQuery(text);
      return db
        .prepare(searchHits(['deal'], sq))
        .pluck()
        .all(searchParams(sq));
    };
    assert.deepEqual(hits('ромашкоцвет'), [deal]);
    db.prepare("UPDATE deals SET deleted_at=datetime('now') WHERE id=?").run(deal);
    core.searchIndex.refresh();
    assert.deepEqual(hits('ромашкоцвет'), []);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
