// Защита от дублей: контакт или компанию с тем же телефоном, почтой,
// ИНН (у компании ещё и сайтом) не завести ни руками, ни по API, ни загрузкой. Правило держит сама база: триггеры
// перед записью ищут совпадение в таблице ключей entity_keys и отменяют запись ошибкой «DUPLICATE …». Поэтому дубль
// не проходит ни через один путь, даже забытый маршрут или загрузчик на Python (tools/import/crm_db.py регистрирует
// те же функции). Маршруты сначала сами ищут совпадение (findDuplicate) и отвечают по-человечески: форма — 409 со
// ссылкой, API и загрузки — берут существующую запись.
//
// Ключи — те же, что у поиска дублей (server/duplicates.js): телефон в любом написании, почта строчными, ИНН, сайт.
// Исключение: общий телефон или почта у разных людей одной компании — не дубль. Тот же человек в той же
// компании (то же имя) — дубль. Запись с duplicate_ok=1 (администратор нажал «Всё равно создать») триггеры пропускают.
// Совпадение по одному названию компании — только предупреждение (nameSimilar), запись его не останавливает.
// Правка проверяет только новые телефоны и почту: накопленные дубли (до защиты) правятся как обычно, пока их не склеят.
// Смену компании или имени у контакта с общим номером офиса триггер не проверяет (строгая проверка остановила бы
// перенос контактов при слиянии компаний): её ловит маршрут правки через editDuplicate.
import {
  allowingDuplicates,
  companyKey,
  duplicatesAllowed,
  emailKeys,
  emailsOf,
  innKey,
  isDuplicateError,
  isInnField,
  personKey,
  phoneKeys,
  siteKey,
} from './duplicates.js';

export const KINDS = Object.freeze(['contact', 'company']);
const TABLE = { contact: 'contacts', company: 'companies' };

// ключи записи строками «вид:значение»; у контакта — телефоны и почта, у компании — ещё сайт
export function dupKeys(kind, phone, workPhone, email, website) {
  const keys = new Set([
    ...[phone, workPhone].flatMap(phoneKeys).map(key => 'phone:' + key),
    ...emailKeys(email).map(key => 'email:' + key),
  ]);
  if (kind === 'company' && siteKey(website)) keys.add('site:' + siteKey(website));
  return [...keys];
}
export const dupInn = raw => innKey(raw);
// поле ИНН — правило в server/duplicates.js (одно на поиск дублей и защиту)
export { isInnField };

// функции для триггеров — в каждом подключении, которое пишет контакты и компании (основное, поток загрузки, скрипты);
// без них запись в эти таблицы падает «no such function»: забыть регистрацию нельзя
export function registerDuplicateFunctions(db) {
  db.function('dup_keys', { deterministic: true }, (kind, phone, workPhone, email, website) =>
    JSON.stringify(dupKeys(kind, phone, workPhone, email, website)),
  );
  db.function('dup_person', { deterministic: true }, name => personKey(name));
  db.function('dup_inn', { deterministic: true }, raw => dupInn(raw));
  db.function('dup_inn_field', { deterministic: true }, name => isInnField(name));
  db.function('dup_allowed', { deterministic: false }, () => duplicatesAllowed());
  db.function('dup_company', { deterministic: true }, name => companyKey(name));
}

const hasColumn = (db, table, column) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some(row => row.name === column);

// ключи из колонок записи (SQL): у контакта website нет — NULL
const keysSql = (kind, alias) =>
  `dup_keys('${kind}', ${alias}.phone, ${kind === 'contact' ? `${alias}.work_phone` : 'NULL'}, ${alias}.email || ',' || ${alias}.email2 || ',' || ${alias}.email3, ${
    kind === 'company' ? `${alias}.website` : 'NULL'
  })`;
// ИНН записи из дополнительных полей (SQL): строки с колонкой key
const innRowsSql = (kind, idExpr) =>
  `SELECT 'inn:' || dup_inn(v.value) key FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id
     WHERE f.entity_type='${kind}' AND dup_inn_field(f.name)=1 AND v.entity_id=${idExpr} AND dup_inn(v.value)<>''`;
// все ключи записи для таблицы: телефоны, почта, сайт, ИНН; у компании ещё название (name:… только для предупреждения,
// проверки триггеров по нему не идут: dup_keys названия не даёт)
const allKeysSql = (kind, alias) =>
  `SELECT value key FROM json_each(${keysSql(kind, alias)}) UNION ${innRowsSql(kind, `${alias}.id`)}${
    kind === 'company' ? ` UNION SELECT 'name:' || dup_company(${alias}.name) WHERE dup_company(${alias}.name)<>''` : ''
  }`;
// совпадение «не дубль»: оба контакта в одной компании и имена разные (общий номер офиса)
const sameOffice = (kind, alias) =>
  kind === 'contact'
    ? ` AND NOT (${alias}.company_id IS NOT NULL AND k.company_id=${alias}.company_id AND k.person<>dup_person(${alias}.name))`
    : '';

// команда меняет только флаг: проверяемые колонки и корзина те же (флаг вместе с новым телефоном — проверка как обычно)
const sameColumns = columns =>
  [...columns.split(', '), 'deleted_at'].map(column => `NEW.${column} IS OLD.${column}`).join(' AND ');

function triggers(kind) {
  const table = TABLE[kind];
  const columns =
    kind === 'contact' ? 'phone, work_phone, email, email2, email3' : 'phone, email, email2, email3, website';
  // ключи пересчитываются и при смене имени и компании контакта (исключение «общий номер офиса»), названия компании
  const keyColumns = kind === 'contact' ? `${columns}, name, company_id` : `${columns}, name`;
  const company = kind === 'contact' ? 'NEW.company_id' : 'NULL';
  const person = kind === 'contact' ? 'dup_person(NEW.name)' : "''";
  const insertKeys = `INSERT INTO entity_keys (kind,key,entity_id,company_id,person)
      SELECT '${kind}', key, NEW.id, ${company}, ${person} FROM (${allKeysSql(kind, 'NEW')}) WHERE NEW.deleted_at IS NULL;`;
  return `
    CREATE TRIGGER IF NOT EXISTS dup_${table}_insert BEFORE INSERT ON ${table}
    WHEN NEW.deleted_at IS NULL AND COALESCE(NEW.duplicate_ok,0)=0 AND dup_allowed()=0 BEGIN
      SELECT RAISE(ABORT, 'DUPLICATE ${kind}') WHERE EXISTS (
        SELECT 1 FROM json_each(${keysSql(kind, 'NEW')}) j CROSS JOIN entity_keys k ON k.kind='${kind}' AND k.key=j.value
        WHERE 1${sameOffice(kind, 'NEW')});
    END;
    -- флаг duplicate_ok пускает только уже признанные совпадения: новые ключи проверяются и у такой записи. Без проверки —
    -- только сама отметка флага (0 → 1) и запись под allowingDuplicates (dup_allowed)
    CREATE TRIGGER IF NOT EXISTS dup_${table}_update BEFORE UPDATE OF ${columns}, deleted_at, duplicate_ok ON ${table}
    WHEN NEW.deleted_at IS NULL AND dup_allowed()=0
      AND NOT (COALESCE(NEW.duplicate_ok,0)=1 AND COALESCE(OLD.duplicate_ok,0)=0 AND ${sameColumns(columns)}) BEGIN
      SELECT RAISE(ABORT, 'DUPLICATE ${kind}') WHERE EXISTS (
        SELECT 1 FROM json_each(${keysSql(kind, 'NEW')}) j
          CROSS JOIN entity_keys k ON k.kind='${kind}' AND k.key=j.value AND k.entity_id<>NEW.id
        WHERE (OLD.deleted_at IS NOT NULL OR (COALESCE(OLD.duplicate_ok,0)=1 AND COALESCE(NEW.duplicate_ok,0)=0)
               OR j.value NOT IN (SELECT value FROM json_each(${keysSql(kind, 'OLD')})))${sameOffice(kind, 'NEW')});
      SELECT RAISE(ABORT, 'DUPLICATE ${kind}') WHERE OLD.deleted_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM (${innRowsSql(kind, 'NEW.id')}) i
          CROSS JOIN entity_keys k ON k.kind='${kind}' AND k.key=i.key AND k.entity_id<>NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS dup_${table}_keys_insert AFTER INSERT ON ${table} BEGIN
      ${insertKeys}
    END;
    CREATE TRIGGER IF NOT EXISTS dup_${table}_keys_update AFTER UPDATE OF ${keyColumns}, deleted_at ON ${table} BEGIN
      DELETE FROM entity_keys WHERE kind='${kind}' AND entity_id=OLD.id;
      ${insertKeys}
    END;
    CREATE TRIGGER IF NOT EXISTS dup_${table}_keys_delete AFTER DELETE ON ${table} BEGIN
      DELETE FROM entity_keys WHERE kind='${kind}' AND entity_id=OLD.id;
    END;`;
}

// ИНН живёт в дополнительном поле: проверка и ключ — триггерами на custom_field_values. Новый ИНН проверяется и у записи
// с флагом duplicate_ok (флаг пускает только признанные совпадения); прежний ИНН, записанный заново, — нет
const ENTITY_ALIVE = (kindExpr, idExpr) => `CASE ${kindExpr}
    WHEN 'contact' THEN (SELECT deleted_at IS NULL FROM contacts WHERE id=${idExpr})
    WHEN 'company' THEN (SELECT deleted_at IS NULL FROM companies WHERE id=${idExpr})
  END`;
const innTriggers = () => {
  const check = event => `
    CREATE TRIGGER IF NOT EXISTS dup_inn_${event} BEFORE ${event.toUpperCase()}${
      event === 'update' ? ' OF value' : ''
    } ON custom_field_values
    WHEN dup_inn(NEW.value)<>'' AND dup_allowed()=0${
      event === 'update' ? ' AND dup_inn(NEW.value)<>dup_inn(OLD.value)' : ''
    } BEGIN
      SELECT RAISE(ABORT, 'DUPLICATE inn') WHERE EXISTS (
        SELECT 1 FROM custom_fields f CROSS JOIN entity_keys k
          ON k.kind=f.entity_type AND k.key='inn:' || dup_inn(NEW.value) AND k.entity_id<>NEW.entity_id
        WHERE f.id=NEW.field_id AND f.entity_type IN ('contact','company') AND dup_inn_field(f.name)=1
          AND ${ENTITY_ALIVE('f.entity_type', 'NEW.entity_id')}=1
          -- запись поля идёт через INSERT … ON CONFLICT: BEFORE INSERT срабатывает и на перезапись. ИНН, который у записи
          -- уже есть (то же или другое написание), — не новый
          AND NOT EXISTS (SELECT 1 FROM entity_keys s WHERE s.kind=f.entity_type
            AND s.key='inn:' || dup_inn(NEW.value) AND s.entity_id=NEW.entity_id));
    END;`;
  const sync = (event, row) => `
    CREATE TRIGGER IF NOT EXISTS dup_inn_keys_${event} AFTER ${event.toUpperCase()}${
      event === 'update' ? ' OF value' : ''
    } ON custom_field_values BEGIN
      DELETE FROM entity_keys WHERE key LIKE 'inn:%' AND entity_id=${row}.entity_id
        AND kind=(SELECT entity_type FROM custom_fields WHERE id=${row}.field_id AND dup_inn_field(name)=1);
      ${
        event === 'delete'
          ? ''
          : `INSERT INTO entity_keys (kind,key,entity_id,company_id,person)
        SELECT f.entity_type, 'inn:' || dup_inn(NEW.value), NEW.entity_id,
          CASE f.entity_type WHEN 'contact' THEN (SELECT company_id FROM contacts WHERE id=NEW.entity_id) END,
          CASE f.entity_type WHEN 'contact' THEN (SELECT dup_person(name) FROM contacts WHERE id=NEW.entity_id) ELSE '' END
        FROM custom_fields f
        WHERE f.id=NEW.field_id AND f.entity_type IN ('contact','company') AND dup_inn_field(f.name)=1
          AND dup_inn(NEW.value)<>'' AND ${ENTITY_ALIVE('f.entity_type', 'NEW.entity_id')}=1;`
      }
    END;`;
  return check('insert') + check('update') + sync('insert', 'NEW') + sync('update', 'OLD') + sync('delete', 'OLD');
};

// ключи всех живых записей — при первом запуске с защитой от дублей (накопленные дубли остаются, их склеивают отдельно)
function backfill(db) {
  const insert = db.prepare(
    'INSERT INTO entity_keys (kind,key,entity_id,company_id,person) VALUES (@kind,@key,@id,@company,@person)',
  );
  const innFieldIds = kind =>
    db
      .prepare('SELECT id,name FROM custom_fields WHERE entity_type=?')
      .all(kind)
      .filter(f => isInnField(f.name))
      .map(f => f.id);
  for (const kind of KINDS) {
    // страницами по номеру: писать, пока открыт курсор чтения, better-sqlite3 не даёт, а вся таблица в памяти —
    // лишние мегабайты на 200 000 контактов
    const page = db.prepare(
      kind === 'contact'
        ? 'SELECT id,name,company_id,phone,work_phone,email,email2,email3 FROM contacts WHERE deleted_at IS NULL AND id>? ORDER BY id LIMIT 5000'
        : 'SELECT id,name,phone,email,email2,email3,website FROM companies WHERE deleted_at IS NULL AND id>? ORDER BY id LIMIT 5000',
    );
    const meta = new Map();
    for (let rows = page.all(0); rows.length; rows = page.all(rows.at(-1).id))
      for (const row of rows) {
        const company = kind === 'contact' ? row.company_id : null;
        const person = kind === 'contact' ? personKey(row.name) : '';
        meta.set(row.id, { company, person });
        for (const key of dupKeys(kind, row.phone, row.work_phone, emailsOf(row), row.website))
          insert.run({ kind, key, id: row.id, company, person });
        if (kind === 'company' && companyKey(row.name))
          insert.run({ kind, key: 'name:' + companyKey(row.name), id: row.id, company, person });
      }
    const fields = innFieldIds(kind);
    if (!fields.length) continue;
    const values = db
      .prepare(`SELECT entity_id,value FROM custom_field_values WHERE field_id IN (${fields.map(() => '?').join(',')})`)
      .all(...fields);
    const seen = new Set();
    for (const { entity_id: id, value } of values) {
      const inn = dupInn(value);
      if (!inn || !meta.has(id) || seen.has(`${id}:${inn}`)) continue;
      seen.add(`${id}:${inn}`);
      insert.run({ kind, key: 'inn:' + inn, id, ...meta.get(id) });
    }
  }
}

// версия правил защиты: поднять при любой смене ключей (phoneKeys, emailKeys, siteKey, isInnField…) или триггеров —
// при запуске триггеры пересоздаются, а entity_keys всей базы строится заново (на 200 000 записей — секунды на машине разработчика)
// версия 3: почта в ключах — «Почта», «Почта 2», «Почта 3»
const RULES_VERSION = 3;
export function createDuplicateGuard(db) {
  registerDuplicateFunctions(db);
  for (const table of Object.values(TABLE))
    if (!hasColumn(db, table, 'duplicate_ok'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN duplicate_ok INTEGER NOT NULL DEFAULT 0 CHECK(duplicate_ok IN (0,1))`);
  db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS dup_guard_version (version INTEGER NOT NULL)');
    // правила ключей или триггеров поменялись (RULES_VERSION) — триггеры заново и ключи всей базы заново
    const stored = db.prepare('SELECT version FROM dup_guard_version').pluck().get();
    const stale = stored !== RULES_VERSION;
    if (stale)
      for (const name of db
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'dup\\_%' ESCAPE '\\'")
        .pluck()
        .all())
        db.exec(`DROP TRIGGER ${name}`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS entity_keys (
        kind TEXT NOT NULL CHECK(kind IN ('contact','company')),
        key TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        company_id INTEGER,
        person TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_entity_keys_key ON entity_keys(kind, key);
      CREATE INDEX IF NOT EXISTS idx_entity_keys_entity ON entity_keys(entity_id, kind);
      ${triggers('contact')}
      ${triggers('company')}
      ${innTriggers()}
    `);
    if (stale) {
      db.exec('DELETE FROM entity_keys');
      backfill(db);
      db.exec('DELETE FROM dup_guard_version');
      db.prepare('INSERT INTO dup_guard_version (version) VALUES (?)').run(RULES_VERSION);
    }
  })();
}

export { isDuplicateError, allowingDuplicates };
// запись маршрута: «Всё равно» администратора (allow) — без проверок базы, иначе как обычно
export const forcedWrite = (allow, write) => (allow ? allowingDuplicates(write) : write());

// поле стало или перестало быть полем ИНН (переименовали): ключи ИНН этого типа записей — заново из всех полей ИНН.
// Редкое действие настройки, не растущая работа: один проход по значениям полей ИНН
export function rebuildInnKeys(db, kind) {
  const table = TABLE[kind];
  db.prepare("DELETE FROM entity_keys WHERE kind=? AND key>='inn:' AND key<'inn;'").run(kind);
  db.prepare(
    `INSERT INTO entity_keys (kind,key,entity_id,company_id,person)
      SELECT DISTINCT @kind, 'inn:' || dup_inn(v.value), v.entity_id,
        ${kind === 'contact' ? 'e.company_id' : 'NULL'}, ${kind === 'contact' ? 'dup_person(e.name)' : "''"}
      FROM custom_fields f JOIN custom_field_values v ON v.field_id=f.id JOIN ${table} e ON e.id=v.entity_id
      WHERE f.entity_type=@kind AND dup_inn_field(f.name)=1 AND dup_inn(v.value)<>'' AND e.deleted_at IS NULL`,
  ).run({ kind });
}

// все совпадения черновика: [{ id, by, key }] по номеру записи. row — поля черновика (phone, work_phone, email,
// website, name, company_id, inn); exceptId — сама запись при правке. Исключение «общий офис» — как в триггере
export function findDuplicates(db, kind, row, { exceptId = null } = {}) {
  const keys = dupKeys(kind, row.phone, row.work_phone, emailsOf(row), row.website);
  // inn — строка или список (у записи может быть несколько полей ИНН)
  for (const raw of [].concat(row.inn ?? [])) if (dupInn(raw)) keys.push('inn:' + dupInn(raw));
  if (!keys.length) return [];
  const office = kind === 'contact' && row.company_id ? { company: row.company_id, person: personKey(row.name) } : null;
  return db
    .prepare(
      `SELECT k.entity_id id, k.key FROM json_each(@keys) j CROSS JOIN entity_keys k ON k.kind=@kind AND k.key=j.value
        WHERE (@except IS NULL OR k.entity_id<>@except)
          AND NOT (@company IS NOT NULL AND k.company_id=@company AND k.person<>@person)
        ORDER BY k.entity_id`,
    )
    .all({
      keys: JSON.stringify(keys),
      kind,
      except: exceptId,
      company: office?.company ?? null,
      person: office?.person ?? '',
    })
    .map(hit => ({ id: hit.id, by: hit.key.split(':')[0], key: hit.key }));
}

// запись, с которой совпадает новый черновик: { id, by } или null
export function findDuplicate(db, kind, row, options) {
  const [hit] = findDuplicates(db, kind, row, options);
  return hit ? { id: hit.id, by: hit.by } : null;
}

// правка записи id: совпадение, которого не было до правки, или null. Так накопленный дубль (до защиты) правится как
// обычно, а смена компании или имени у контакта с общим номером офиса ловится (триггер её не видит)
export function editDuplicate(db, kind, id, before, after) {
  const was = new Set(findDuplicates(db, kind, before, { exceptId: id }).map(hit => `${hit.id}|${hit.key}`));
  const hit = findDuplicates(db, kind, after, { exceptId: id }).find(item => !was.has(`${item.id}|${item.key}`));
  return hit ? { id: hit.id, by: hit.by } : null;
}

// ИНН записи из дополнительного поля «ИНН» (первое непустое)
export const innOf = (db, kind, id) =>
  db
    .prepare(
      'SELECT v.value,f.name FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.entity_type=? AND v.entity_id=?',
    )
    .all(kind, id)
    .find(row => isInnField(row.name) && dupInn(row.value))?.value || '';

// все ИНН записи (у неё может быть несколько полей ИНН)
const innsOf = (db, kind, id) =>
  db
    .prepare(
      'SELECT v.value,f.name FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.entity_type=? AND v.entity_id=?',
    )
    .all(kind, id)
    .filter(row => isInnField(row.name) && dupInn(row.value))
    .map(row => row.value);

// слияние ids (главная первой) в запись с итоговыми значениями after: совпадение с записью вне слияния, которого не было
// ни у одной из сливаемых до слияния, или null. Накопленный дубль сливаемых остаётся, новый чужой телефон — нет
export function mergeDuplicate(db, kind, ids, after) {
  const table = kind === 'contact' ? 'contacts' : 'companies',
    merged = new Set(ids),
    was = new Set();
  for (const id of ids) {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    for (const hit of findDuplicates(db, kind, { ...row, inn: innsOf(db, kind, id) })) was.add(`${hit.id}|${hit.key}`);
  }
  const hit = findDuplicates(db, kind, after).find(item => !merged.has(item.id) && !was.has(`${item.id}|${item.key}`));
  return hit ? { id: hit.id, by: hit.by } : null;
}
