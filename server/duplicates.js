// Дубли контактов и компаний: поиск похожих, слияние с выбором значений и откат слияния.
//
// Похожими считаем записи с одним телефоном (в любом написании: 8 и +7, скобки, пробелы, несколько номеров через
// запятую), одной почтой, одним ИНН (дополнительное поле «ИНН»), одним сайтом, а компании — ещё и с одним названием
// без «ООО», кавычек, регистра и «ё». Контакты с одним именем — только внутри одной компании: тёзки встречаются.
//
// Слияние: главная запись получает выбранные значения; сделки, задачи, примечания, история, файлы и контакты
// компании переезжают к ней; остальные записи уходят в корзину с отметкой merged_into. Всё, что сдвинули,
// записано в entity_merges — откат возвращает ровно это, не трогая того, что с тех пор поменяли руками.

import { splitExt } from '../src/phone-mask.js';

const LEGAL = [
  'ооо',
  'оао',
  'зао',
  'пао',
  'нао',
  'ао',
  'ип',
  'чп',
  'тоо',
  'нко',
  'ано',
  'фгуп',
  'гуп',
  'муп',
  'гк',
  'llc',
  'ltd',
  'inc',
  'gmbh',
  'llp',
  'plc',
  'corp',
  'co',
];
const legalWord = new RegExp(`(^|\\s)(${LEGAL.join('|')})(?=\\s|$)`, 'g');
const fold = text =>
  String(text || '')
    .toLocaleLowerCase('ru')
    .replaceAll('ё', 'е');

export const phoneKeys = raw =>
  String(raw || '')
    .split(/[,;/\n]+/)
    .map(part => {
      // добавочный («доб. 12») к номеру не относится
      let digits = splitExt(part).main.replace(/\D/g, '');
      if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
      if (digits.length === 10 && digits[0] === '9') digits = '7' + digits;
      return digits.length >= 7 ? digits : '';
    })
    .filter(Boolean);
export const emailKeys = raw =>
  String(raw || '')
    .split(/[\s,;]+/)
    .map(part => part.trim().toLowerCase())
    .filter(part => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(part));
// все почты записи одной строкой для ключей дублей: «Почта», «Почта 2», «Почта 3» (emailKeys делит по запятой)
export const emailsOf = row => [row?.email, row?.email2, row?.email3].filter(Boolean).join(',');
// новые почты — в пустые поля «Почта», «Почта 2», «Почта 3» по порядку; четвёртая и дальше — через «, » в «Почте 3».
// Почта, что уже есть у записи (без учёта регистра), не повторяется. Возврат — три поля записи целиком
export function appendEmails(row, emails) {
  const out = { email: row?.email || '', email2: row?.email2 || '', email3: row?.email3 || '' };
  const have = new Set(emailKeys(emailsOf(out)));
  for (const part of [].concat(emails ?? []).flatMap(raw => String(raw || '').split(/[\s,;]+/))) {
    const [key] = emailKeys(part);
    if (!key || have.has(key)) continue;
    have.add(key);
    const slot = ['email', 'email2', 'email3'].find(name => !out[name]);
    if (slot) out[slot] = part.trim();
    else out.email3 = `${out.email3}, ${part.trim()}`;
  }
  return out;
}
export const companyKey = name => {
  const key = fold(name)
    .replace(/[«»"'„“”`’]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(legalWord, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return key.length >= 2 ? key : '';
};
export const personKey = name => {
  const words = fold(name)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.length ? words.sort().join(' ') : '';
};
export const innKey = raw => {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length === 10 || digits.length === 12 ? digits : '';
};
export const siteKey = raw => {
  const text = String(raw || '')
    .trim()
    .toLowerCase();
  if (!text) return '';
  try {
    const host = new URL(/^[a-z]+:\/\//.test(text) ? text : 'http://' + text).hostname.replace(/^www\./, '');
    return host.includes('.') ? host : '';
  } catch {
    return '';
  }
};

// запись отменена защитой от дублей (триггеры server/duplicate-guard.js)
// дополнительное поле ИНН: «ИНН» отдельным словом в названии — «ИНН», «ИНН компании», «инн/кпп»; «Длинна» — нет.
// Копия на Python — tools/import/dup_keys.py (сверка — tests/duplicate-keys-parity.test.js)
const INN_WORD = /(^|[^0-9a-zа-яё])инн([^0-9a-zа-яё]|$)/;
export const isInnField = name => (INN_WORD.test(String(name || '').toLocaleLowerCase('ru')) ? 1 : 0);
export const isDuplicateError = error => /\bDUPLICATE (contact|company|inn)\b/.test(String(error?.message || ''));
// выполнить запись; если её не пускает защита от дублей — отметить запись разрешённым дублем и повторить.
// Слияние и его откат намеренно оставляют дубли раздельными (пользователь выбрал, что склеивать), поэтому им можно.
// Запись, которую код проверил сам и пускает дублем («Всё равно» администратора, слияние накопленных): на время write
// триггеры молчат (функция dup_allowed, server/duplicate-guard.js). Флаг duplicate_ok сам по себе освобождает запись
// только от уже признанных совпадений: новый чужой телефон, почту, ИНН база проверяет и у неё
let allowing = 0;
export const duplicatesAllowed = () => (allowing ? 1 : 0);
export function allowingDuplicates(write) {
  allowing++;
  try {
    return write();
  } finally {
    allowing--;
  }
}
const allowDuplicate = (db, table, id, write) => {
  try {
    write();
  } catch (error) {
    if (!isDuplicateError(error)) throw error;
    db.prepare(`UPDATE ${table} SET duplicate_ok=1 WHERE id=?`).run(id);
    allowingDuplicates(write);
  }
};

const REASONS = {
  phone: 'тот же телефон',
  email: 'та же почта',
  inn: 'тот же ИНН',
  site: 'тот же сайт',
  name: 'похожее название',
  person: 'то же имя в той же компании',
};
// ключи одной записи: [вид, значение]
export const keysOf = (kind, row, inn = '') => [
  ...[row.phone, row.work_phone].flatMap(phoneKeys).map(key => ['phone', key]),
  ...emailKeys(emailsOf(row)).map(key => ['email', key]),
  ...(innKey(inn) ? [['inn', innKey(inn)]] : []),
  ...(kind === 'company'
    ? [
        ...(siteKey(row.website) ? [['site', siteKey(row.website)]] : []),
        ...(companyKey(row.name) ? [['name', companyKey(row.name)]] : []),
      ]
    : row.company_id && personKey(row.name)
      ? [['person', `${row.company_id}:${personKey(row.name)}`]]
      : []),
];

// группы похожих записей: объединяем записи с общим ключом; пары, которые пометили «это разные», не связываем.
// skip — виды ключей, по которым не сравнивать (скрытые от роли телефон и почта, hiddenDuplicateKeys в present.js)
export function groupDuplicates(kind, rows, innById = new Map(), dismissed = new Set(), skip = []) {
  const parent = new Map(rows.map(row => [row.id, row.id]));
  const find = id => {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  const buckets = new Map();
  for (const row of rows)
    for (const [type, key] of keysOf(kind, row, innById.get(row.id))) {
      if (skip.includes(type)) continue;
      const bucket = buckets.get(type + ':' + key) || { type, ids: [] };
      bucket.ids.push(row.id);
      buckets.set(type + ':' + key, bucket);
    }
  const reasons = new Map();
  for (const { type, ids } of buckets.values()) {
    // слишком общий ключ (офисный номер на сотню контактов) — не повод сливать
    if (ids.length < 2 || ids.length > 20) continue;
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) {
        const [a, b] = ids[i] < ids[j] ? [ids[i], ids[j]] : [ids[j], ids[i]];
        if (dismissed.has(`${a}:${b}`)) continue;
        parent.set(find(a), find(b));
        const pair = `${a}:${b}`;
        reasons.set(pair, new Set([...(reasons.get(pair) || []), type]));
      }
  }
  const groups = new Map();
  for (const row of rows) {
    const root = find(row.id);
    groups.set(root, [...(groups.get(root) || []), row.id]);
  }
  return [...groups.values()]
    .filter(ids => ids.length > 1)
    .map(ids => {
      const types = new Set();
      for (const [pair, set] of reasons) {
        const [a, b] = pair.split(':').map(Number);
        if (ids.includes(a) && ids.includes(b)) for (const type of set) types.add(type);
      }
      return { ids: ids.sort((a, b) => a - b), reasons: [...types].map(type => REASONS[type]) };
    })
    .sort((a, b) => b.ids.length - a.ids.length || b.ids.at(-1) - a.ids.at(-1));
}

const FIELDS = {
  contact: [
    'name',
    'company_id',
    'owner_id',
    'phone',
    'work_phone',
    'email',
    'email2',
    'email3',
    'position',
    'notes',
    'tags',
  ],
  company: ['name', 'owner_id', 'website', 'address', 'phone', 'email', 'email2', 'email3', 'notes', 'tags'],
};
const LIMITS = {
  name: 255,
  phone: 80,
  work_phone: 80,
  email: 254,
  email2: 254,
  email3: 500,
  position: 255,
  website: 255,
  address: 500,
  notes: 5000,
  tags: 1000,
};
const TABLE = { contact: 'contacts', company: 'companies' };
const placeholders = list => list.map(() => '?').join(',');

export function createDuplicates(db) {
  for (const table of ['contacts', 'companies'])
    if (
      !db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some(column => column.name === 'merged_into')
    )
      db.exec(`ALTER TABLE ${table} ADD COLUMN merged_into INTEGER REFERENCES ${table}(id) ON DELETE SET NULL`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_merges (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('contact','company')),
      target_id INTEGER NOT NULL,
      source_ids_json TEXT NOT NULL,
      label TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      undone_at TEXT,
      undone_by INTEGER REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_entity_merges_kind ON entity_merges(kind, id);
    CREATE TABLE IF NOT EXISTS duplicate_dismissals (
      kind TEXT NOT NULL CHECK(kind IN ('contact','company')),
      a_id INTEGER NOT NULL,
      b_id INTEGER NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (kind, a_id, b_id)
    );
  `);

  // ИНН берём из дополнительного поля ИНН (isInnField: SQLite lower() кириллицу не переводит, «ИНН» прописными
  // через LIKE не находился)
  const innFields = kind =>
    db
      .prepare('SELECT id,name FROM custom_fields WHERE entity_type=?')
      .all(kind)
      .filter(row => isInnField(row.name))
      .map(row => row.id);
  const innValues = (kind, ids = null) => {
    const fields = innFields(kind);
    if (!fields.length) return new Map();
    const rows = db
      .prepare(
        `SELECT entity_id,value FROM custom_field_values WHERE field_id IN (${placeholders(fields)})${ids ? ` AND entity_id IN (${placeholders(ids)})` : ''}`,
      )
      .all(...fields, ...(ids || []));
    return new Map(rows.map(row => [row.entity_id, row.value]));
  };
  const dismissedPairs = kind =>
    new Set(
      db
        .prepare('SELECT a_id,b_id FROM duplicate_dismissals WHERE kind=?')
        .all(kind)
        .map(row => `${row.a_id}:${row.b_id}`),
    );
  // visible — условие видимости { sql, params } для таблицы под псевдонимом e (entityListSql политики); null — все
  const liveRows = (kind, visible = null) =>
    db
      .prepare(
        `SELECT e.* FROM ${TABLE[kind]} e WHERE e.deleted_at IS NULL${visible && visible.sql !== '1' ? ` AND ${visible.sql}` : ''} ORDER BY e.id`,
      )
      .all(visible ? visible.params : {});

  // карточки записей для сравнения: поля, что к ним привязано, кто ответственный
  function describe(kind, ids) {
    if (!ids.length) return [];
    const list = placeholders(ids);
    const rows = db
      .prepare(
        kind === 'contact'
          ? `SELECT c.*,co.name company_name,u.name owner_name,
              (SELECT COUNT(DISTINCT d.id) FROM deals d LEFT JOIN deal_contacts dc ON dc.deal_id=d.id
                WHERE d.deleted_at IS NULL AND (d.contact_id=c.id OR dc.contact_id=c.id)) deals_count,
              (SELECT COUNT(*) FROM tasks t WHERE t.contact_id=c.id AND t.deleted_at IS NULL) tasks_count
             FROM contacts c LEFT JOIN companies co ON co.id=c.company_id LEFT JOIN users u ON u.id=c.owner_id
             WHERE c.id IN (${list})`
          : `SELECT c.*,u.name owner_name,
              (SELECT COUNT(*) FROM deals d WHERE d.company_id=c.id AND d.deleted_at IS NULL) deals_count,
              (SELECT COUNT(*) FROM tasks t WHERE t.company_id=c.id AND t.deleted_at IS NULL) tasks_count,
              (SELECT COUNT(*) FROM contacts x WHERE x.company_id=c.id AND x.deleted_at IS NULL) contacts_count
             FROM companies c LEFT JOIN users u ON u.id=c.owner_id WHERE c.id IN (${list})`,
      )
      .all(...ids);
    const notes = db
      .prepare(
        `SELECT entity_id,COUNT(*) n FROM entity_notes WHERE entity_type=? AND entity_id IN (${list}) GROUP BY entity_id`,
      )
      .all(kind, ...ids);
    const files = db
      .prepare(
        `SELECT entity_id,COUNT(*) n FROM attachments WHERE entity_type=? AND entity_id IN (${list}) GROUP BY entity_id`,
      )
      .all(kind, ...ids);
    const custom = db
      .prepare(
        `SELECT v.entity_id,v.field_id,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id
         WHERE f.entity_type=? AND v.entity_id IN (${list}) AND v.value<>''`,
      )
      .all(kind, ...ids);
    const count = (list, id) => list.find(row => row.entity_id === id)?.n || 0;
    return ids.map(id => {
      const row = rows.find(item => item.id === id);
      return {
        ...row,
        notes_count: count(notes, id),
        files_count: count(files, id),
        custom: Object.fromEntries(
          custom.filter(item => item.entity_id === id).map(item => [item.field_id, item.value]),
        ),
      };
    });
  }

  // skip — виды ключей, по которым не сравнивать (как у groupDuplicates)
  function groups(kind, visible = null, skip = []) {
    const rows = liveRows(kind, visible);
    return groupDuplicates(kind, rows, innValues(kind), dismissedPairs(kind), skip).map(group => ({
      ...group,
      items: describe(kind, group.ids),
    }));
  }

  // предупреждение при создании: похожие на то, что вводят сейчас
  function similar(kind, draft, visible = null, exceptId = null, skip = []) {
    const wanted = new Set(
      keysOf(kind, draft, draft.inn)
        .filter(([type]) => !skip.includes(type))
        .map(([type, key]) => type + ':' + key),
    );
    if (!wanted.size) return [];
    const inn = innValues(kind);
    const found = liveRows(kind, visible)
      .filter(row => row.id !== exceptId)
      .map(row => ({
        row,
        hits: keysOf(kind, row, inn.get(row.id)).filter(([type, key]) => wanted.has(type + ':' + key)),
      }))
      .filter(item => item.hits.length)
      .slice(0, 5);
    return found.map(({ row, hits }) => ({
      id: row.id,
      name: row.name,
      phone: row.phone,
      email: row.email,
      reasons: [...new Set(hits.map(([type]) => REASONS[type]))],
    }));
  }

  // входящая заявка: уже заведённая запись. Контакт — по почте, потом по телефону в любом написании;
  // компания — по названию без формы собственности, кавычек и регистра. Первая по id, как раньше, из тех, что видит
  // принимающий (visible — проверка политики по номеру): невидимая запись не привязывается, будто совпадения нет
  function existing(kind, draft, visible) {
    // проверка видимости обязательна: без неё вызов получил бы чужую запись
    if (typeof visible !== 'function') throw new Error('existing: нужна проверка видимости');
    const order = kind === 'contact' ? ['email', 'phone'] : ['name'];
    const wanted = keysOf(kind, draft);
    const rows = liveRows(kind);
    for (const type of order) {
      const keys = new Set(wanted.filter(([t]) => t === type).map(([, key]) => key));
      if (!keys.size) continue;
      const row = rows.find(
        item => keysOf(kind, item).some(([t, key]) => t === type && keys.has(key)) && visible(item.id),
      );
      if (row) return row.id;
    }
    return null;
  }

  function dismiss(kind, ids, userId) {
    const insert = db.prepare('INSERT OR IGNORE INTO duplicate_dismissals (kind,a_id,b_id,user_id) VALUES (?,?,?,?)');
    const sorted = [...ids].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i++)
      for (let j = i + 1; j < sorted.length; j++) insert.run(kind, sorted[i], sorted[j], userId);
  }

  // values — итоговые значения полей главной записи, custom — {id поля: значение} ('' — пусто)
  function merge({ kind, targetId, sourceIds, values, custom, userId, event }) {
    const table = TABLE[kind],
      all = [targetId, ...sourceIds],
      list = placeholders(sourceIds);
    const target = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(targetId),
      sources = db.prepare(`SELECT * FROM ${table} WHERE id IN (${list})`).all(...sourceIds);
    const fieldIds = db
      .prepare('SELECT id FROM custom_fields WHERE entity_type=?')
      .all(kind)
      .map(row => row.id);
    const targetCustom = db
      .prepare(
        `SELECT field_id,value FROM custom_field_values WHERE entity_id=? AND field_id IN (${placeholders(fieldIds.length ? fieldIds : [0])})`,
      )
      .all(targetId, ...(fieldIds.length ? fieldIds : [0]));
    const moved = {};
    const move = (name, sql, args, rows) => {
      moved[name] = rows;
      if (rows.length) db.prepare(sql).run(...args);
    };
    const ids = sql => db.prepare(sql).all(...sourceIds);

    // сделки, задачи, примечания, история, файлы; у компании — ещё её контакты
    if (kind === 'contact') {
      move(
        'deals',
        `UPDATE deals SET contact_id=? WHERE contact_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,contact_id "from" FROM deals WHERE contact_id IN (${list})`),
      );
      const links = ids(`SELECT deal_id,contact_id "from" FROM deal_contacts WHERE contact_id IN (${list})`);
      const had = new Set(
        db
          .prepare('SELECT deal_id FROM deal_contacts WHERE contact_id=?')
          .all(targetId)
          .map(row => row.deal_id),
      );
      moved.deal_links = links;
      moved.deal_links_added = [...new Set(links.map(row => row.deal_id))].filter(dealId => !had.has(dealId));
      const add = db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)');
      for (const dealId of moved.deal_links_added) add.run(dealId, targetId);
      if (links.length) db.prepare(`DELETE FROM deal_contacts WHERE contact_id IN (${list})`).run(...sourceIds);
      move(
        'tasks',
        `UPDATE tasks SET contact_id=? WHERE contact_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,contact_id "from" FROM tasks WHERE contact_id IN (${list})`),
      );
      // звонки и переписка (финальная проверка, I1): собеседник мессенджера, строки переписки и заявки «Входящих»
      // переходят к главному контакту. Иначе следующее сообщение собеседника искало бы контакт в корзине
      // (PEER_CONTACT_SQL берёт только живые) и падало новой заявкой. Собеседник — ключ (подключение, канал, peer),
      // у него один контакт, поэтому перенос без столкновений. Индексы: idx_channel_peers_contact,
      // idx_deal_communications_contact, idx_inbox_contact
      move(
        'channel_peers',
        `UPDATE channel_peers SET contact_id=? WHERE contact_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT integration_id,channel,peer,contact_id "from" FROM channel_peers WHERE contact_id IN (${list})`),
      );
      move(
        'deal_communications',
        `UPDATE deal_communications SET contact_id=? WHERE contact_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,contact_id "from" FROM deal_communications WHERE contact_id IN (${list})`),
      );
      move(
        'inbox_leads',
        `UPDATE inbox_leads SET contact_id=? WHERE contact_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,contact_id "from" FROM inbox_leads WHERE contact_id IN (${list})`),
      );
    } else {
      move(
        'deals',
        `UPDATE deals SET company_id=? WHERE company_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,company_id "from" FROM deals WHERE company_id IN (${list})`),
      );
      move(
        'tasks',
        `UPDATE tasks SET company_id=? WHERE company_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,company_id "from" FROM tasks WHERE company_id IN (${list})`),
      );
      move(
        'contacts',
        `UPDATE contacts SET company_id=? WHERE company_id IN (${list})`,
        [targetId, ...sourceIds],
        ids(`SELECT id,company_id "from" FROM contacts WHERE company_id IN (${list})`),
      );
    }
    for (const name of ['entity_notes', 'entity_activity', 'attachments'])
      move(
        name,
        `UPDATE ${name} SET entity_id=? WHERE entity_type=? AND entity_id IN (${list})`,
        [targetId, kind, ...sourceIds],
        db
          .prepare(`SELECT id,entity_id "from" FROM ${name} WHERE entity_type=? AND entity_id IN (${list})`)
          .all(kind, ...sourceIds),
      );

    // вторые записи — в корзину раньше, чем главная получит их телефон, почту, ИНН: иначе это дубль живой записи
    db.prepare(`UPDATE ${table} SET deleted_at=CURRENT_TIMESTAMP,merged_into=? WHERE id IN (${list})`).run(
      targetId,
      ...sourceIds,
    );
    // главная запись: выбранные значения и дополнительные поля. Значение может совпасть с записью, которую не
    // склеивали (её оставили отдельно) — тогда главная остаётся разрешённым дублем
    const fields = FIELDS[kind];
    const upsert = db.prepare(
      'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
    );
    allowDuplicate(db, table, targetId, () => {
      db.prepare(`UPDATE ${table} SET ${fields.map(field => field + '=?').join(',')} WHERE id=?`).run(
        ...fields.map(field => values[field]),
        targetId,
      );
      for (const [fieldId, value] of Object.entries(custom))
        if (value === '')
          db.prepare('DELETE FROM custom_field_values WHERE field_id=? AND entity_id=?').run(fieldId, targetId);
        else upsert.run(fieldId, targetId, value);
    });
    const names = sources.map(row => `«${row.name}»`).join(', ');
    const label = `${kind === 'contact' ? 'Контакты' : 'Компании'} объединены: ${all.length}`;
    event(kind, targetId, userId, `Объединено с ${names}`);
    const merge = db
      .prepare(
        'INSERT INTO entity_merges (kind,target_id,source_ids_json,label,snapshot_json,user_id) VALUES (?,?,?,?,?,?)',
      )
      .run(
        kind,
        targetId,
        JSON.stringify(sourceIds),
        `«${values.name}» ← ${names}`,
        JSON.stringify({ target, targetCustom, fieldIds, moved }),
        userId,
      );
    return { id: Number(merge.lastInsertRowid), label, count: all.length };
  }

  // откат: возвращаем то, что сдвинули, если с тех пор это не меняли; записи — из корзины
  function undoMerge(mergeId, userId, event) {
    const merge = db.prepare('SELECT * FROM entity_merges WHERE id=? AND undone_at IS NULL').get(mergeId);
    if (!merge) return null;
    const { kind, target_id: targetId } = merge,
      table = TABLE[kind],
      sourceIds = JSON.parse(merge.source_ids_json),
      { target, targetCustom, fieldIds, moved } = JSON.parse(merge.snapshot_json);
    const column = kind === 'contact' ? 'contact_id' : 'company_id';
    let restored = 0;
    const back = (sql, rows) => {
      const statement = db.prepare(sql);
      for (const row of rows) restored += statement.run(row.from, row.id, targetId).changes;
    };
    back(`UPDATE deals SET ${column}=? WHERE id=? AND ${column}=?`, moved.deals || []);
    back(`UPDATE tasks SET ${column}=? WHERE id=? AND ${column}=?`, moved.tasks || []);
    if (moved.contacts) back('UPDATE contacts SET company_id=? WHERE id=? AND company_id=?', moved.contacts);
    for (const name of ['entity_notes', 'entity_activity', 'attachments'])
      back(`UPDATE ${name} SET entity_id=? WHERE id=? AND entity_id=?`, moved[name] || []);
    if (kind === 'contact') {
      const relink = db.prepare('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)');
      for (const row of moved.deal_links || []) relink.run(row.deal_id, row.from);
      const unlink = db.prepare(
        'DELETE FROM deal_contacts WHERE deal_id=? AND contact_id=? AND deal_id NOT IN (SELECT id FROM deals WHERE contact_id=?)',
      );
      for (const dealId of moved.deal_links_added || []) unlink.run(dealId, targetId, targetId);
      back('UPDATE deal_communications SET contact_id=? WHERE id=? AND contact_id=?', moved.deal_communications || []);
      back('UPDATE inbox_leads SET contact_id=? WHERE id=? AND contact_id=?', moved.inbox_leads || []);
      const peerBack = db.prepare(
        'UPDATE channel_peers SET contact_id=? WHERE integration_id=? AND channel=? AND peer=? AND contact_id=?',
      );
      for (const row of moved.channel_peers || [])
        restored += peerBack.run(row.from, row.integration_id, row.channel, row.peer, targetId).changes;
    }
    const fields = FIELDS[kind];
    const insert = db.prepare('INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)');
    allowDuplicate(db, table, targetId, () => {
      db.prepare(`UPDATE ${table} SET ${fields.map(field => field + '=?').join(',')} WHERE id=?`).run(
        ...fields.map(field => target[field]),
        targetId,
      );
      if (fieldIds.length)
        db.prepare(`DELETE FROM custom_field_values WHERE entity_id=? AND field_id IN (${placeholders(fieldIds)})`).run(
          targetId,
          ...fieldIds,
        );
      for (const row of targetCustom) insert.run(row.field_id, targetId, row.value);
    });
    // вернувшиеся записи — те самые дубли, которые склеивали: откат оставляет их раздельными по слову пользователя
    const restore = db.prepare(`UPDATE ${table} SET deleted_at=NULL,merged_into=NULL WHERE merged_into=? AND id=?`);
    for (const sourceId of sourceIds) allowDuplicate(db, table, sourceId, () => restore.run(targetId, sourceId));
    db.prepare('UPDATE entity_merges SET undone_at=CURRENT_TIMESTAMP,undone_by=? WHERE id=?').run(userId, mergeId);
    event(kind, targetId, userId, 'Объединение отменено');
    return { kind, targetId, sourceIds, restored };
  }

  // visible — как у groups: объединения, где главная запись видна (в подписи — названия записей)
  function history(kind, visible = null, limit = 50) {
    return db
      .prepare(
        `SELECT m.id,m.kind,m.target_id,m.source_ids_json,m.label,m.created_at,m.undone_at,u.name user_name
         FROM entity_merges m LEFT JOIN users u ON u.id=m.user_id
         WHERE m.kind=?${visible && visible.sql !== '1' ? ` AND EXISTS (SELECT 1 FROM ${TABLE[kind]} e WHERE e.id=m.target_id AND ${visible.sql})` : ''}
         ORDER BY m.id DESC LIMIT ?`,
      )
      .all(kind, limit, visible ? visible.params : {})
      .map(({ source_ids_json, ...row }) => ({ ...row, source_ids: JSON.parse(source_ids_json) }));
  }

  return { FIELDS, LIMITS, groups, describe, similar, existing, dismiss, merge, undoMerge, history };
}
