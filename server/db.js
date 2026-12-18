import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { dropLegacyColumns, migrateRoles } from './access/migrate.js';
import { SCHEMA } from './schema.js';
import { createDuplicateGuard } from './duplicate-guard.js';
import { createThreadSecret, fillConvKeysOnce } from './comms/thread-key.js';
import { createCursorSecret } from './comms/cursor.js';
import { createChatLeadIndex } from './comms/chat-lead-index.js';
import { createChatRegistry } from './comms/chat-registry.js';
import { MAILING_SCHEMA } from './comms/mailing-schema.js';

function renameDealAmountToPrice(db) {
  const columns = db
    .prepare('PRAGMA table_info(deals)')
    .all()
    .map(column => column.name);
  const swap = list => (Array.isArray(list) ? list.map(key => (key === 'amount' ? 'price' : key)) : list);
  const fixJson = (raw, fix) => {
    try {
      return JSON.stringify(fix(JSON.parse(raw)));
    } catch {
      return raw;
    }
  };
  const tableExists = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // настройки переводим всегда, если в них остался 'amount': так и в базе, где таблицы сделок ещё не было
  const stale = raw => typeof raw === 'string' && raw.includes('amount');
  db.transaction(() => {
    if (columns.includes('amount') && !columns.includes('price'))
      db.exec(`DROP TRIGGER IF EXISTS trg_webhook_deal_created;
        DROP TRIGGER IF EXISTS trg_webhook_deal_stage_changed;
        DROP TRIGGER IF EXISTS trg_deal_field_price;
        ALTER TABLE deals RENAME COLUMN amount TO price;`);
    if (tableExists('app_settings'))
      for (const key of ['deal_field_order', 'deal_fields_shown']) {
        const row = db.prepare('SELECT value FROM app_settings WHERE key=?').get(key);
        if (stale(row?.value))
          db.prepare('UPDATE app_settings SET value=? WHERE key=?').run(fixJson(row.value, swap), key);
      }
    for (const [table, column] of [
      ['deal_card_layouts', 'fields_json'],
      ['deal_list_columns', 'columns_json'],
    ])
      if (tableExists(table))
        for (const row of db.prepare(`SELECT rowid id,${column} v FROM ${table}`).all())
          if (stale(row.v))
            db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`).run(fixJson(row.v, swap), row.id);
    if (tableExists('deal_saved_filters'))
      for (const row of db.prepare('SELECT id,filter_json v FROM deal_saved_filters').all())
        if (stale(row.v))
          db.prepare('UPDATE deal_saved_filters SET filter_json=? WHERE id=?').run(
            fixJson(row.v, f => {
              if (!f || typeof f !== 'object') return f;
              const out = { ...f };
              for (const [from, to] of [
                ['amountFrom', 'priceFrom'],
                ['amountTo', 'priceTo'],
              ])
                if (from in out) {
                  out[to] = out[from];
                  delete out[from];
                }
              return out;
            }),
            row.id,
          );
  })();
}

// Загрузка таблиц через агента: план живёт в базе, а не в памяти сервера, и переживает
// перезапуск. Строки плана — персональные данные из таблицы, поэтому они удаляются после применения или через 24 часа
// (server/import/plans.js). Индексы дублей нужны поиску «того же человека» и ИНН: без них серверная загрузка на
// 200 000 сделок перебирала бы контакты и значения полей на каждую строку. Условие CREATE INDEX IF NOT EXISTS:
// откат версии индексам не мешает. Индекс по почте — на встроенном lower(): своя функция в индексе сломала бы
// скрипты, которые открывают базу без сервера
function createImportTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS import_plans (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('new_deals','update_deals')),
      settings_json TEXT NOT NULL,
      columns_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'collecting'
        CHECK(status IN ('collecting','computing','ready','blocked','applying','applied','failed')),
      rows_count INTEGER NOT NULL DEFAULT 0,
      rows_bytes INTEGER NOT NULL DEFAULT 0,
      summary_json TEXT,
      result_json TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      applied_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_import_plans_user ON import_plans(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_import_plans_expires ON import_plans(expires_at);
    CREATE TABLE IF NOT EXISTS import_plan_rows (
      plan_id INTEGER NOT NULL REFERENCES import_plans(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      row_json TEXT NOT NULL,
      PRIMARY KEY(plan_id, seq)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);
    CREATE INDEX IF NOT EXISTS idx_contacts_work_phone ON contacts(work_phone);
    CREATE INDEX IF NOT EXISTS idx_contacts_email_lower ON contacts(lower(email));
    CREATE INDEX IF NOT EXISTS idx_custom_values_value ON custom_field_values(field_id, value);
  `);
}

// есть ли столбец в таблице — для миграций «добавить столбец, если его ещё нет»
const hasColumn = (db, table, column) => {
  for (const info of db.pragma(`table_info(${table})`)) {
    if (info.name === column) return true;
  }
  return false;
};

// добавляет столбцы, которых в базе ещё нет: [таблица, столбец, определение]; определение дословно уходит в ALTER TABLE
function addMissingColumns(db, additions) {
  for (const [table, column, definition] of additions) {
    if (hasColumn(db, table, column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

// custom_fields старой базы без options_json: таблица пересоздаётся, поля и порядок переносятся
function rebuildCustomFields(db) {
  const steps = [
    `CREATE TABLE custom_fields_new (id INTEGER PRIMARY KEY, entity_type TEXT NOT NULL CHECK(entity_type IN ('deal','contact','company')), name TEXT NOT NULL, field_type TEXT NOT NULL CHECK(field_type IN ('text','number','date','url','select')), options_json TEXT NOT NULL DEFAULT '[]', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    `INSERT INTO custom_fields_new (id,entity_type,name,field_type,sort_order,created_at) SELECT id,entity_type,name,field_type,sort_order,created_at FROM custom_fields`,
    'DROP TABLE custom_fields',
    'ALTER TABLE custom_fields_new RENAME TO custom_fields',
    'CREATE INDEX idx_custom_fields_type ON custom_fields(entity_type,sort_order)',
  ];
  // внешние ключи на время пересборки выключены, иначе DROP TABLE стёр бы значения полей по каскаду
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => steps.forEach(sql => db.exec(sql)))();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// Звонки и переписка из интеграций. integration_links — подключение
// телефонии или мессенджеров (его ключ API и вебхук), channel_peers — кто есть кто в мессенджере без номера телефона
// (Telegram): заполняется, когда менеджер принимает заявку или привязывает переписку к контакту
// Почта: подключение вида mail — один ящик (mailbox). Общий ящик (mail_personal=0) или личный ящик
// сотрудника mail_owner_id; mail_inbox — письмо с незнакомого адреса на общий ящик становится заявкой «Входящих»
const INTEGRATION_LINKS_TABLE = `(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('telephony','messaging','mail')),
    channels_json TEXT NOT NULL DEFAULT '[]',
    pipeline_id INTEGER REFERENCES pipelines(id) ON DELETE SET NULL,
    missed_task INTEGER NOT NULL DEFAULT 1 CHECK(missed_task IN (0,1)),
    webhook_endpoint_id INTEGER REFERENCES webhook_endpoints(id) ON DELETE SET NULL,
    api_key_id INTEGER REFERENCES api_keys(id) ON DELETE SET NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    mailbox TEXT,
    mail_personal INTEGER NOT NULL DEFAULT 0 CHECK(mail_personal IN (0,1)),
    mail_owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    mail_inbox INTEGER NOT NULL DEFAULT 1 CHECK(mail_inbox IN (0,1))
  )`;
const LINK_COLUMNS =
  'id,name,kind,channels_json,pipeline_id,missed_task,webhook_endpoint_id,api_key_id,active,created_at';

// integration_links до почты: вид без 'mail' в CHECK и без колонок ящика. CHECK меняется только пересборкой (по образцу
// rebuildDealCommunications): строки переносятся с теми же id, индексы таблицы — заново после переименования. Внешние
// ключи на время пересборки выключены: иначе DROP TABLE обнулил бы integration_id у переписки и стёр channel_peers
function rebuildIntegrationLinks(db) {
  const own = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE tbl_name='integration_links' AND type IN ('index','trigger') AND sql IS NOT NULL",
    )
    .pluck()
    .all();
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE integration_links_new ${INTEGRATION_LINKS_TABLE}`);
      db.exec(`INSERT INTO integration_links_new (${LINK_COLUMNS}) SELECT ${LINK_COLUMNS} FROM integration_links`);
      db.exec('DROP TABLE integration_links');
      db.exec('ALTER TABLE integration_links_new RENAME TO integration_links');
      own.forEach(sql => db.exec(sql));
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function createCommunicationLinks(db) {
  const old = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='integration_links'").pluck().get();
  if (old && !old.includes("'mail'")) rebuildIntegrationLinks(db);
  db.exec(`CREATE TABLE IF NOT EXISTS integration_links ${INTEGRATION_LINKS_TABLE};
  CREATE TABLE IF NOT EXISTS messenger_senders (
    integration_id INTEGER NOT NULL REFERENCES integration_links(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY(integration_id,user_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_messenger_senders_user ON messenger_senders(user_id);
  CREATE TABLE IF NOT EXISTS messenger_daily (
    integration_id INTEGER NOT NULL REFERENCES integration_links(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    sent INTEGER NOT NULL,
    PRIMARY KEY(integration_id,day)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS channel_peers (
    integration_id INTEGER NOT NULL REFERENCES integration_links(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    peer TEXT NOT NULL,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    PRIMARY KEY(integration_id, channel, peer)
  );
  -- собеседник контакта в канале («Написать» контакту, server/comms/actions.js) и удаление контакта (каскад) — по индексу
  CREATE INDEX IF NOT EXISTS idx_channel_peers_contact ON channel_peers(contact_id);`);
  addMissingColumns(db, [['integration_links', 'daily_limit', 'INTEGER CHECK(daily_limit>0)']]);
  // ключ мостика — у одного подключения: по ключу server/comms/api.js находит подключение. Строки с общим
  // ключом, записанные до индекса руками, кроме первой (её и брал LINK_SQL), отвязываются — иначе индекс не создать
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_integration_links_key'").get()) {
    db.exec(`UPDATE integration_links SET api_key_id=NULL WHERE api_key_id IS NOT NULL
      AND id NOT IN (SELECT MIN(id) FROM integration_links WHERE api_key_id IS NOT NULL GROUP BY api_key_id)`);
    db.exec(
      'CREATE UNIQUE INDEX idx_integration_links_key ON integration_links(api_key_id) WHERE api_key_id IS NOT NULL',
    );
  }
}

// deal_communications после пересборки. Колонки до important — прежние, в прежнем порядке. Звонок с незнакомого
// номера живёт при заявке «Входящих» (inbox_lead_id), пока её не примут, поэтому у строки ровно одно из deal_id
// inbox_lead_id и chat_id (диалог до создания заявки). source: 'manual' — записано руками или перенесено из amo, 'integration' — пришло через подключение.
// status: у звонка answered, missed, busy, failed; у исходящего сообщения pending, sent, delivered, read, failed.
// seen_at у входящего: когда сотрудник открыл переписку или ответил, NULL — новое
const DEAL_COMMUNICATIONS_TABLE = `(
    id INTEGER PRIMARY KEY,
    deal_id INTEGER REFERENCES deals(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK(kind IN ('call','email','message')),
    direction TEXT NOT NULL CHECK(direction IN ('incoming','outgoing')),
    subject TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    attachments_json TEXT NOT NULL DEFAULT '[]',
    important INTEGER NOT NULL DEFAULT 0 CHECK(important IN (0,1)),
    source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','integration')),
    integration_id INTEGER REFERENCES integration_links(id) ON DELETE SET NULL,
    external_id TEXT,
    channel TEXT,
    peer TEXT,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
    status TEXT CHECK(status IS NULL OR status IN ('answered','missed','busy','failed','pending','sent','delivered','read')),
    duration_sec INTEGER,
    recording_url TEXT,
    inbox_lead_id INTEGER REFERENCES inbox_leads(id) ON DELETE CASCADE,
    reply_to_id INTEGER REFERENCES deal_communications(id) ON DELETE SET NULL,
    seen_at TEXT,
    conv_key TEXT,
    external_files_json TEXT NOT NULL DEFAULT '[]',
    error_text TEXT,
    thread_key TEXT,
    meta_json TEXT,
    chat_id INTEGER REFERENCES chat_rooms(id),
    CHECK ((deal_id IS NOT NULL) + (inbox_lead_id IS NOT NULL) + (chat_id IS NOT NULL) = 1),
    CHECK (chat_id IS NULL OR (kind='message' AND source='integration'))
  )`;
// повтор события сервиса не создаёт дубль; лента сделки и окно чата страницами (deal_id=? AND id<? ORDER BY id DESC)
// и последнее касание в карточке (server/core.js) — без сортировки во временном B-дереве; переписка контакта; звонки заявки; новые входящие на карточках воронки
// и в окне чата (один запрос на страницу карточек через json_each(@ids)); журнал действий за период — по времени
// записи (server/journal.js: на 2 млн сообщений перебор переписки стоил секунду на машине разработчика); один разговор
// сделки в окне чата — по ключу conv_key в порядке номера (страница истории, вкладки, «прочитано»); ответы на
// удаляемую строку (reply_to_id ... ON DELETE SET NULL) — по частичному индексу: без него каждое удаление строки
// переписки перебирало всю таблицу (финальная проверка, C1: 727 мс на сделку с 10 сообщениями при 2 млн строк, Мак);
// есть ли у подключения переписка (удаление подключения с перепиской запрещено) и ссылка внешнего ключа при удалении
// подключения без переписки — по частичному индексу integration_id (финальная проверка, M1; строки из amo и ручные
// записи без подключения в индекс не входят)
const DEAL_COMMUNICATIONS_INDEXES = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_deal_communications_external ON deal_communications(integration_id, external_id)
    WHERE external_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_deal_communications_deal ON deal_communications(deal_id, id);
  CREATE INDEX IF NOT EXISTS idx_deal_communications_contact ON deal_communications(contact_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_deal_communications_inbox ON deal_communications(inbox_lead_id);
  CREATE INDEX IF NOT EXISTS idx_deal_communications_unseen ON deal_communications(deal_id)
    WHERE direction='incoming' AND seen_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_deal_communications_created ON deal_communications(created_at);
  CREATE INDEX IF NOT EXISTS idx_deal_communications_conv ON deal_communications(deal_id, conv_key, id);
  CREATE INDEX IF NOT EXISTS idx_deal_communications_reply ON deal_communications(reply_to_id)
    WHERE reply_to_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_deal_communications_link ON deal_communications(integration_id)
    WHERE integration_id IS NOT NULL;`;

// deal_id NOT NULL снимается только пересборкой таблицы (по образцу rebuildCustomFields). Строки переносятся с теми же
// id, прежняя переписка считается прочитанной (seen_at = created_at). Индексы и триггеры таблицы (idx_deal_communications
// из schema.js, триггеры поиска server/search-index.js и любые другие) снимаются вместе со старой таблицей — их текст
// берётся из sqlite_master до пересборки и выполняется после. Триггеры и представления других таблиц, которые читают
// deal_communications, на время пересборки тоже снимаются: иначе переименование споткнулось бы о ссылку на удалённую таблицу
function rebuildDealCommunications(db, preserve = false) {
  const own = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_master WHERE tbl_name='deal_communications' AND type IN ('index','trigger') AND sql IS NOT NULL",
    )
    .all();
  const readers = db
    .prepare(
      "SELECT type,name,sql FROM sqlite_master WHERE type IN ('trigger','view') AND tbl_name<>'deal_communications' AND sql LIKE '%deal_communications%'",
    )
    .all();
  // При переходе с двух мест хранения на три сохраняем все дополнительные столбцы и статусы.
  const columns = preserve
    ? db
        .pragma('table_info(deal_communications)')
        .map(c => '"' + c.name.replaceAll('"', '""') + '"')
        .join(',')
    : 'id,deal_id,user_id,kind,direction,subject,body,created_at,attachments_json,important,source,seen_at';
  const steps = [
    ...readers.map(({ type, name }) => `DROP ${type.toUpperCase()} "${name}"`),
    `CREATE TABLE deal_communications_new ${DEAL_COMMUNICATIONS_TABLE}`,
    preserve
      ? `INSERT INTO deal_communications_new (${columns}) SELECT ${columns} FROM deal_communications`
      : `INSERT INTO deal_communications_new (${columns})
      SELECT id,deal_id,user_id,kind,direction,subject,body,created_at,attachments_json,important,'manual',created_at
      FROM deal_communications`,
    'DROP TABLE deal_communications',
    'ALTER TABLE deal_communications_new RENAME TO deal_communications',
    ...own.filter(o => !preserve || !o.name.startsWith('comms_chats_')).map(({ sql }) => sql),
    ...(preserve ? ['DROP INDEX IF EXISTS idx_comms_chats_leads'] : []),
    ...readers.map(({ sql }) => sql),
  ];
  // внешние ключи на время пересборки выключены: DROP TABLE со включёнными ключами удалял бы строки по ссылкам
  // и проверял ссылку reply_to_id новой таблицы на удаляемую
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => steps.forEach(sql => db.exec(sql)))();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// первая воронка пустой установки
const FIRST_PIPELINE_STAGES = [
  ['Новый лид', '#f6ef9c', 'active'],
  ['Взят в работу', '#f5e768', 'active'],
  ['Лид квалифицирован', '#ecd679', 'active'],
  ['Встреча назначена', '#bcd3f6', 'active'],
  ['Встреча проведена + КП отправлено', '#a8d8e4', 'active'],
  ['Переговоры', '#b9d5ef', 'active'],
  ['Отправлен счёт', '#cdbfe9', 'active'],
  ['Согласование договора', '#b7d9b1', 'active'],
  ['Успешно реализовано', '#a9ddb1', 'won'],
  ['Закрыто и не реализовано', '#e8b7b7', 'lost'],
];
function seedFirstPipeline(db) {
  if (db.prepare('SELECT id FROM pipelines LIMIT 1').get()) return;
  const { lastInsertRowid: pipelineId } = db
    .prepare('INSERT INTO pipelines (name) VALUES (?)')
    .run('Воронка — новые лиды');
  const addStage = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
  FIRST_PIPELINE_STAGES.forEach(([name, color, kind], order) => addStage.run(pipelineId, name, color, order, kind));
}

// чтение базы через mmap (скорость; tests/sqlite-mmap.test.js): страницы — файловый кэш системы, при
// нехватке памяти ядро забирает их само. SQLITE_MMAP_MB — размер, 0 — выключить; по умолчанию 256
export const mmapBytes = () => {
  const mb = Number.parseInt(process.env.SQLITE_MMAP_MB ?? '256', 10);
  return Number.isInteger(mb) && mb >= 0 ? mb * 1024 * 1024 : 256 * 1024 * 1024;
};

// прежнее имя файла базы (прежде — opencrm.db): база открывается
// по пути …/today-crm.db, а рядом лежит только старый файл — он переименовывается до открытия. Сначала -wal и -shm,
// потом сама база: оборванное посередине переименование следующий запуск доводит до конца, журнал WAL не теряется.
// Откат на прежний образ с новым DATABASE_PATH открывает ту же базу
export const LEGACY_DB_NAME = 'opencrm.db';
export function adoptLegacyDb(file) {
  if (basename(file) !== 'today-crm.db' || existsSync(file)) return false;
  const old = join(dirname(file), LEGACY_DB_NAME);
  if (!existsSync(old)) return false;
  for (const suffix of ['-wal', '-shm']) if (existsSync(old + suffix)) renameSync(old + suffix, file + suffix);
  renameSync(old, file);
  console.log(`today-crm: база ${LEGACY_DB_NAME} переименована в ${basename(file)}`);
  return true;
}

export function createDb(path = process.env.DATABASE_PATH || './data/today-crm.db') {
  const inMemory = path === ':memory:';
  const file = inMemory ? path : resolve(path);
  if (!inMemory) mkdirSync(dirname(file), { recursive: true });
  if (!inMemory) adoptLegacyDb(file);
  const db = new Database(file);
  // secure_delete=FAST («Переезд из ОМА»): освобождённое место страницы зануляется без лишнего ввода-вывода,
  // поэтому стёртый токен ОМА (migration_jobs.token) не лежит в файле базы до переиспользования страницы. Цена —
  // обнуление внутри страницы, которая и так пишется
  for (const setting of [
    'journal_mode = WAL',
    'foreign_keys = ON',
    `mmap_size = ${mmapBytes()}`,
    'secure_delete = FAST',
  ]) {
    db.pragma(setting);
  }
  renameDealAmountToPrice(db);
  db.exec(SCHEMA);
  // защита форм заявок: форма, подозрение с причиной, повторы одной заявки
  addMissingColumns(db, [
    ['inbox_leads', 'form_id', 'INTEGER REFERENCES lead_forms(id) ON DELETE SET NULL'],
    ['inbox_leads', 'suspicious', "TEXT NOT NULL DEFAULT ''"],
    ['inbox_leads', 'repeats', 'INTEGER NOT NULL DEFAULT 0'],
    ['inbox_leads', 'last_repeat_at', 'TEXT'],
  ]);
  db.exec('CREATE INDEX IF NOT EXISTS idx_inbox_form ON inbox_leads(form_id, created_at)');
  // архив воронок: работа не ведётся, но удалять жалко — воронка уходит в раздел «Архив» меню сделок
  addMissingColumns(db, [['pipelines', 'archived_at', 'TEXT']]);
  // группы воронок: плашка в меню «Сделки»; порядок сквозной — server/pipeline-order.js
  db.exec(
    'CREATE TABLE IF NOT EXISTS pipeline_groups (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0)',
  );
  addMissingColumns(db, [['pipelines', 'group_id', 'INTEGER REFERENCES pipeline_groups(id) ON DELETE SET NULL']]);
  // избранные воронки сотрудника: раздел «Избранное» сверху меню «Сделки», свой порядок у каждого
  db.exec(`CREATE TABLE IF NOT EXISTS pipeline_favorites (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pipeline_id INTEGER NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, pipeline_id))`);
  // ширины колонок списка сделок у пользователя: { ключ колонки: ширина в px }
  addMissingColumns(db, [
    ['deal_list_columns', 'widths_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['deal_card_layouts', 'show_avatar', 'INTEGER NOT NULL DEFAULT 1 CHECK(show_avatar IN (0,1))'],
  ]);
  if (!hasColumn(db, 'custom_fields', 'options_json')) rebuildCustomFields(db);
  addMissingColumns(db, [
    ['tasks', 'task_type', "TEXT NOT NULL DEFAULT 'Связаться'"],
    ['tasks', 'completion_result', "TEXT NOT NULL DEFAULT ''"],
    ['tasks', 'company_id', 'INTEGER REFERENCES companies(id) ON DELETE CASCADE'],
    ['tasks', 'deleted_at', 'TEXT'],
    ['tasks', 'duration_minutes', 'INTEGER NOT NULL DEFAULT 0'],
    ['tasks', 'all_day', 'INTEGER NOT NULL DEFAULT 0'],
  ]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_company ON tasks(company_id, completed_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_contact_live ON tasks(contact_id,completed_at,deleted_at);`);
  addMissingColumns(db, [
    ['deals', 'deleted_at', 'TEXT'],
    ['deals', 'loss_reason', "TEXT NOT NULL DEFAULT ''"],
    ['notes', 'pinned', 'INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1))'],
  ]);
  db.exec(
    'INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) SELECT d.id,d.contact_id FROM deals d JOIN contacts c ON c.id=d.contact_id WHERE d.contact_id IS NOT NULL',
  );
  addMissingColumns(
    db,
    ['contacts', 'companies'].flatMap(table => [
      [table, 'deleted_at', 'TEXT'],
      [table, 'tags', "TEXT NOT NULL DEFAULT ''"],
      [table, 'owner_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
    ]),
  );
  addMissingColumns(db, [
    ['companies', 'address', "TEXT NOT NULL DEFAULT ''"],
    ['custom_fields', 'api_only', 'INTEGER NOT NULL DEFAULT 0 CHECK(api_only IN (0,1))'],
    // today CRM: у контакта два телефона — «Мобильный» (phone) и «Рабочий» (work_phone, с «доб.»)
    ['contacts', 'work_phone', "TEXT NOT NULL DEFAULT ''"],
    // today CRM: у контакта и компании до трёх почт — «Почта» (email), «Почта 2», «Почта 3»
    ...['contacts', 'companies'].flatMap(table => [
      [table, 'email2', "TEXT NOT NULL DEFAULT ''"],
      [table, 'email3', "TEXT NOT NULL DEFAULT ''"],
    ]),
  ]);
  // today CRM: имя и фамилия контакта отдельно; name — «Имя Фамилия» для списков, поиска и API.
  // Старые контакты сначала целиком в «Имени» (как выглядели), раскладывает scripts/split-contact-names.mjs.
  // name — в том порядке, как записали («Енютина Анна» или «Анна Енютина»): строка из имени и фамилии в любом порядке.
  // Триггер: name записали в обход first_name/last_name (импорт, перенос, старые скрипты) — строка целиком уходит
  // в «Имя», чтобы три колонки не расходились
  if (!hasColumn(db, 'contacts', 'first_name')) {
    db.exec(`ALTER TABLE contacts ADD COLUMN first_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE contacts ADD COLUMN last_name TEXT NOT NULL DEFAULT '';
      UPDATE contacts SET first_name=name;`);
  }
  db.exec(`DROP TRIGGER IF EXISTS trg_contact_name_insert; DROP TRIGGER IF EXISTS trg_contact_name_update;
    CREATE TRIGGER trg_contact_name_insert AFTER INSERT ON contacts
      WHEN NEW.name NOT IN (trim(NEW.first_name || ' ' || NEW.last_name), trim(NEW.last_name || ' ' || NEW.first_name))
      BEGIN UPDATE contacts SET first_name=NEW.name,last_name='' WHERE id=NEW.id; END;
    CREATE TRIGGER trg_contact_name_update AFTER UPDATE OF name,first_name,last_name ON contacts
      WHEN NEW.name NOT IN (trim(NEW.first_name || ' ' || NEW.last_name), trim(NEW.last_name || ' ' || NEW.first_name))
      BEGIN UPDATE contacts SET first_name=NEW.name,last_name='' WHERE id=NEW.id; END;`);
  const userColumns = db
    .prepare('PRAGMA table_info(users)')
    .all()
    .map(column => column.name);
  // старые столбцы прав (role, *_access и разрешения) есть только у базы до ролей: перенос в роли их читает,
  // после переноса запуск их удаляет (access/migrate.js)
  if (!userColumns.includes('group_id'))
    db.exec('ALTER TABLE users ADD COLUMN group_id INTEGER REFERENCES user_groups(id) ON DELETE SET NULL');
  // язык интерфейса сотрудника: '' — как у установки (app_settings.lang)
  if (!userColumns.includes('lang')) db.exec("ALTER TABLE users ADD COLUMN lang TEXT NOT NULL DEFAULT ''");
  // тема оформления сотрудника: 'auto', 'light', 'graphite', '' — ещё не выбирал; телефон берёт тот же выбор
  if (!userColumns.includes('theme')) db.exec("ALTER TABLE users ADD COLUMN theme TEXT NOT NULL DEFAULT ''");
  // скин сотрудника: '' — без скина, иначе ключ нашего скина
  if (!userColumns.includes('skin')) db.exec("ALTER TABLE users ADD COLUMN skin TEXT NOT NULL DEFAULT ''");
  // свой скин сотрудника (server/routes/skins.js): проверенный скин и имена файлов картинок
  db.exec(`CREATE TABLE IF NOT EXISTS user_skins (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    skin_json TEXT NOT NULL,
    files_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  // через сколько рабочих дней «Пинганул» ставит следующий пинг
  if (!userColumns.includes('ping_days')) db.exec('ALTER TABLE users ADD COLUMN ping_days INTEGER NOT NULL DEFAULT 3');
  // когда администратор последний раз открыл «Поддержать проект»: гасит напоминание до следующего срока
  if (!userColumns.includes('donate_seen_at'))
    db.exec("ALTER TABLE users ADD COLUMN donate_seen_at TEXT NOT NULL DEFAULT ''");
  // напоминание «Расскажите о today CRM» (server/share-reminder.js): когда сотрудник открыл раздел
  if (!userColumns.includes('share_seen_at'))
    db.exec("ALTER TABLE users ADD COLUMN share_seen_at TEXT NOT NULL DEFAULT ''");
  // какую новую версию администратор уже видел в «Обновлениях»: гасит красную цифру до следующей
  if (!userColumns.includes('update_seen_version'))
    db.exec("ALTER TABLE users ADD COLUMN update_seen_version TEXT NOT NULL DEFAULT ''");
  // роли: таблица roles, role_id у сотрудников, перенос старых прав в роли, затем удаление
  // старых столбцов
  migrateRoles(db);
  dropLegacyColumns(db);
  // today CRM: файлы задачи — id вложений сделки/контакта/компании, к которой привязана задача
  if (!hasColumn(db, 'tasks', 'attachments_json'))
    db.exec("ALTER TABLE tasks ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");
  // today CRM: скриншоты и файлы у примечаний и коммуникаций — так же, как у задач
  for (const table of ['notes', 'deal_communications'])
    if (!hasColumn(db, table, 'attachments_json'))
      db.exec(`ALTER TABLE ${table} ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'`);
  // today CRM: «важная» задача — наверху списка в день срока, на розовой подложке
  if (!hasColumn(db, 'deal_communications', 'important'))
    db.exec(
      'ALTER TABLE deal_communications ADD COLUMN important INTEGER NOT NULL DEFAULT 0 CHECK(important IN (0,1))',
    );
  createCommunicationLinks(db);
  db.exec(`CREATE TABLE IF NOT EXISTS chat_rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT, conv_key TEXT NOT NULL UNIQUE, peer_key TEXT NOT NULL,
    pipeline_id INTEGER NOT NULL REFERENCES pipelines(id), title TEXT NOT NULL,
    contact_name TEXT NOT NULL, source TEXT NOT NULL, contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL
  )`);
  if (!hasColumn(db, 'deal_communications', 'inbox_lead_id')) rebuildDealCommunications(db);
  // ключ разговора мессенджера столбцом (server/comms/thread-key.js): окно чата находит
  // разговор по индексу idx_deal_communications_conv. Старые строки заполняет fillConvKeysOnce ниже
  addMissingColumns(db, [['deal_communications', 'conv_key', 'TEXT']]);
  db.exec(DEAL_COMMUNICATIONS_INDEXES);
  // API для мостика (server/comms/api.js): вложения сообщения — ссылки сервиса [{ url, name, mime, size }] (файлы CRM —
  // по-прежнему attachments_json), текст ошибки отправки сообщения (статус failed)
  addMissingColumns(db, [
    ['deal_communications', 'external_files_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['deal_communications', 'error_text', 'TEXT'],
  ]);
  // почта (server/comms/mail.js): thread_key — номер цепочки (Message-ID первого письма), meta_json — поля
  // письма { from, to, cc, message_id, in_reply_to, references }. Ответ в цепочку ищет её по (integration_id, thread_key)
  addMissingColumns(db, [
    ['deal_communications', 'thread_key', 'TEXT'],
    ['deal_communications', 'meta_json', 'TEXT'],
  ]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_deal_communications_thread ON deal_communications(integration_id, thread_key)
    WHERE thread_key IS NOT NULL`);
  if (!hasColumn(db, 'deal_communications', 'chat_id')) rebuildDealCommunications(db, true);
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_communications_chat ON deal_communications(chat_id,id) WHERE chat_id IS NOT NULL',
  );
  // заявка из звонка или сообщения (server/comms/resolve.js): ключ собеседника — 'phone:<цифры>' или
  // '<подключение>:<канал>:<собеседник>'. Повтор с того же номера, пока заявка не разобрана, ложится в неё же —
  // поиск по частичному индексу только неразобранных заявок
  // contact_id — известный контакт заявки (channel_peers, телефон, contact_id от мостика): принятие берёт его, а не ищет
  // заново по телефону и почте (их у контакта из мессенджера может не быть). Индекс — для ON DELETE SET NULL
  addMissingColumns(db, [
    ['inbox_leads', 'peer_key', 'TEXT'],
    ['inbox_leads', 'contact_id', 'INTEGER REFERENCES contacts(id) ON DELETE SET NULL'],
  ]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_inbox_peer_pending ON inbox_leads(peer_key) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS idx_inbox_contact ON inbox_leads(contact_id)`);
  if (!hasColumn(db, 'tasks', 'important'))
    db.exec('ALTER TABLE tasks ADD COLUMN important INTEGER NOT NULL DEFAULT 0 CHECK(important IN (0,1))');
  if (!hasColumn(db, 'tasks', 'created_by'))
    db.exec('ALTER TABLE tasks ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
  if (!hasColumn(db, 'tasks', 'deleted_by'))
    db.exec('ALTER TABLE tasks ADD COLUMN deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
  // today CRM: место карточки в столбце доски (меньше — выше); без значения порядок по -id, новые сверху
  if (!hasColumn(db, 'deals', 'board_position')) db.exec('ALTER TABLE deals ADD COLUMN board_position REAL');
  // доска (server/deal-board.js): числа колонок — из индекса без чтения сделок, первые карточки — в порядке доски;
  // контакты компании — для поиска по компании (server/routes/search.js); примечания сделки — для отчётов
  db.exec(`CREATE INDEX IF NOT EXISTS idx_deals_stage_live ON deals(stage_id, deleted_at, owner_id, price);
    CREATE INDEX IF NOT EXISTS idx_deals_board ON deals(stage_id, COALESCE(board_position, -id), updated_at DESC, id DESC)
      WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id);
    CREATE INDEX IF NOT EXISTS idx_notes_deal ON notes(deal_id, user_id);`);
  createStageHistory(db);
  createFieldHistory(db);
  createImportTables(db);
  createDuplicateGuard(db);
  seedFirstPipeline(db);
  // секрет ключа разговора мессенджера: до первого чтения, потоки на базе только для чтения его находят
  createThreadSecret(db);
  // секрет курсора страниц переписки для агента
  createCursorSecret(db);
  fillConvKeysOnce(db);
  // список разговоров раздела «Диалоги»: таблица и триггеры — после всех правок ленты и ключей разговоров
  createChatRegistry(db);
  createChatLeadIndex(db);
  db.exec(MAILING_SCHEMA);
  db.exec(`CREATE TABLE IF NOT EXISTS message_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    text TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_message_templates_order ON message_templates(sort_order,id);`);
  // Личный адресат правила при удалении подключения не должен превращаться во «все аккаунты».
  db.exec(`CREATE TABLE IF NOT EXISTS autoreply_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    integration_id INTEGER REFERENCES integration_links(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('first','keywords')),
    keywords_json TEXT NOT NULL DEFAULT '[]',
    text TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    sort_order INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_autoreply_order ON autoreply_rules(sort_order,id);
  CREATE INDEX IF NOT EXISTS idx_autoreply_link ON autoreply_rules(integration_id,enabled,sort_order,id);
  CREATE TABLE IF NOT EXISTS autoreply_state (
    integration_id INTEGER NOT NULL REFERENCES integration_links(id) ON DELETE CASCADE,
    peer TEXT NOT NULL,
    sent_ms INTEGER NOT NULL,
    fast INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (integration_id,peer)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS idx_autoreply_minute ON autoreply_state(integration_id,sent_ms);`);
  return db;
}

// Кто сейчас меняет данные: ставит auth/API-ключ на время запроса, читают триггеры истории этапов.
// better-sqlite3 синхронный, поэтому значение живёт ровно в рамках одного обработчика.
// via — источник: null — интерфейс, 'mcp' или 'api' — личный ключ. Ставится только вместе с
// автором: setActor(id) без источника его сбрасывает, поэтому источник прошлого запроса не достаётся следующему
let currentActor = null;
let currentSource = null;
const SOURCES = new Set(['mcp', 'api']);
export const setActor = (userId, via = null) => {
  currentActor = Number.isSafeInteger(userId) ? userId : null;
  currentSource = currentActor != null && SOURCES.has(via) ? via : null;
};
export const currentVia = () => currentSource;
export const currentActorId = () => currentActor;

function createFieldHistory(db) {
  db.function('crm_quiet', { deterministic: false }, () => 0);
  db.exec(`
    CREATE TABLE IF NOT EXISTS deal_field_history (
      id INTEGER PRIMARY KEY,
      deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_field_history_deal ON deal_field_history(deal_id, id);
    CREATE INDEX IF NOT EXISTS idx_field_history_time ON deal_field_history(created_at);
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_price AFTER UPDATE OF price ON deals
      WHEN OLD.price IS NOT NEW.price AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'price',OLD.price,NEW.price,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_responsible AFTER UPDATE OF owner_id ON deals
      WHEN OLD.owner_id IS NOT NEW.owner_id AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'responsible',OLD.owner_id,NEW.owner_id,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_name AFTER UPDATE OF name ON deals
      WHEN OLD.name IS NOT NEW.name AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'name',OLD.name,NEW.name,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_tags AFTER UPDATE OF tags ON deals
      WHEN OLD.tags IS NOT NEW.tags AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'tags',OLD.tags,NEW.tags,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_loss_reason AFTER UPDATE OF loss_reason ON deals
      WHEN OLD.loss_reason IS NOT NEW.loss_reason AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'loss_reason',OLD.loss_reason,NEW.loss_reason,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_contact AFTER UPDATE OF contact_id ON deals
      WHEN OLD.contact_id IS NOT NEW.contact_id AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'contact',OLD.contact_id,NEW.contact_id,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_company AFTER UPDATE OF company_id ON deals
      WHEN OLD.company_id IS NOT NEW.company_id AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'company',OLD.company_id,NEW.company_id,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_field_deleted AFTER UPDATE OF deleted_at ON deals
      WHEN OLD.deleted_at IS NOT NEW.deleted_at AND crm_quiet()=0 BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.id,'deleted',OLD.deleted_at,NEW.deleted_at,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_custom_insert AFTER INSERT ON custom_field_values
      WHEN NEW.value<>'' AND crm_quiet()=0 AND (SELECT entity_type FROM custom_fields WHERE id=NEW.field_id)='deal'
        AND (SELECT created_at FROM deals WHERE id=NEW.entity_id) < CURRENT_TIMESTAMP BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.entity_id,'custom:'||NEW.field_id,NULL,NEW.value,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_custom_update AFTER UPDATE OF value ON custom_field_values
      WHEN OLD.value IS NOT NEW.value AND crm_quiet()=0 AND (SELECT entity_type FROM custom_fields WHERE id=NEW.field_id)='deal'
        AND EXISTS (SELECT 1 FROM deals WHERE id=NEW.entity_id) BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (NEW.entity_id,'custom:'||NEW.field_id,OLD.value,NEW.value,crm_actor());
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_custom_delete AFTER DELETE ON custom_field_values
      WHEN OLD.value<>'' AND crm_quiet()=0 AND (SELECT entity_type FROM custom_fields WHERE id=OLD.field_id)='deal'
        AND EXISTS (SELECT 1 FROM deals WHERE id=OLD.entity_id) BEGIN
      INSERT INTO deal_field_history (deal_id,field,old_value,new_value,user_id) VALUES (OLD.entity_id,'custom:'||OLD.field_id,OLD.value,NULL,crm_actor());
    END;
  `);
}

// История этапов (форк, прежнее имя opencrm): одна строка на каждое попадание сделки в этап, в том числе при создании.
// Пишут триггеры, поэтому история не зависит от того, каким путём сменили этап (карточка, доска, массово, импорт, API).
// Скрипты, открывающие базу напрямую, должны зарегистрировать функцию crm_actor() (может возвращать NULL).
function createStageHistory(db) {
  db.function('crm_actor', { deterministic: false }, () => currentActor);
  const fresh = !db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deal_stage_history'").get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS deal_stage_history (
      id INTEGER PRIMARY KEY,
      deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
      from_pipeline_id INTEGER, from_stage_id INTEGER, from_stage_name TEXT,
      to_pipeline_id INTEGER NOT NULL, to_stage_id INTEGER NOT NULL, to_stage_name TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_stage_history_deal ON deal_stage_history(deal_id, id);
    CREATE INDEX IF NOT EXISTS idx_stage_history_time ON deal_stage_history(created_at);
    CREATE INDEX IF NOT EXISTS idx_stage_history_to ON deal_stage_history(to_stage_id, created_at);
    CREATE TRIGGER IF NOT EXISTS trg_deal_stage_insert AFTER INSERT ON deals BEGIN
      INSERT INTO deal_stage_history (deal_id,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at)
      SELECT NEW.id, s.pipeline_id, s.id, s.name, crm_actor(), NEW.created_at FROM stages s WHERE s.id=NEW.stage_id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_stage_update AFTER UPDATE OF stage_id ON deals WHEN OLD.stage_id IS NOT NEW.stage_id BEGIN
      INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,from_stage_name,to_pipeline_id,to_stage_id,to_stage_name,user_id)
      SELECT NEW.id, o.pipeline_id, o.id, o.name, n.pipeline_id, n.id, n.name, crm_actor()
      FROM stages n LEFT JOIN stages o ON o.id=OLD.stage_id WHERE n.id=NEW.stage_id;
    END;
  `);
  // today CRM: справочник причин отказа — правят администраторы (Настройки, этап «Закрыто» в воронке).
  // Сделка хранит причину текстом (deals.loss_reason); скрытая причина пропадает из выбора, в старых сделках остаётся.
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='loss_reasons'").get()) {
    db.exec(`CREATE TABLE loss_reasons (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, position REAL NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0 CHECK(hidden IN (0,1)), created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    const seed = ['Не устроили условия', 'Дорого', 'Выбрали других', 'Долго не отвечает'];
    const used = db
      .prepare(
        "SELECT DISTINCT trim(loss_reason) name FROM deals WHERE trim(loss_reason)<>'' AND trim(loss_reason)<>'Без причины'",
      )
      .all()
      .map(row => row.name);
    const insert = db.prepare('INSERT OR IGNORE INTO loss_reasons (name,position) VALUES (?,?)');
    [...seed, ...used].forEach((name, index) => insert.run(name.slice(0, 120), index + 1));
  }
  // today CRM: кто создал сделку и кто изменил её последним — для фильтров «Кем создана» и «Кем изменена».
  // Ставят триггеры по crm_actor(): любой код, меняющий updated_at, записывает автора правки. Старые сделки — из истории.
  const dealColumns = db
    .prepare('PRAGMA table_info(deals)')
    .all()
    .map(column => column.name);
  if (!dealColumns.includes('created_by') || !dealColumns.includes('updated_by')) {
    if (!dealColumns.includes('created_by'))
      db.exec('ALTER TABLE deals ADD COLUMN created_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    if (!dealColumns.includes('updated_by'))
      db.exec('ALTER TABLE deals ADD COLUMN updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL');
    db.exec(`
      UPDATE deals SET created_by=(SELECT h.user_id FROM deal_stage_history h WHERE h.deal_id=deals.id AND h.from_stage_id IS NULL AND h.user_id IS NOT NULL AND EXISTS(SELECT 1 FROM users u WHERE u.id=h.user_id) ORDER BY h.id LIMIT 1) WHERE created_by IS NULL;
      UPDATE deals SET updated_by=(SELECT x.user_id FROM (
          SELECT a.user_id, a.created_at, a.id FROM activity a WHERE a.deal_id=deals.id AND a.user_id IS NOT NULL
          UNION ALL SELECT h.user_id, h.created_at, h.id FROM deal_stage_history h WHERE h.deal_id=deals.id AND h.user_id IS NOT NULL
        ) x WHERE EXISTS(SELECT 1 FROM users u WHERE u.id=x.user_id) ORDER BY x.created_at DESC, x.id DESC LIMIT 1) WHERE updated_by IS NULL;
      UPDATE deals SET updated_by=created_by WHERE updated_by IS NULL;
    `);
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_deal_created_by AFTER INSERT ON deals BEGIN
      UPDATE deals SET created_by=COALESCE(NEW.created_by,crm_actor()), updated_by=COALESCE(NEW.updated_by,crm_actor()) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_deal_updated_by AFTER UPDATE OF updated_at ON deals BEGIN
      UPDATE deals SET updated_by=crm_actor() WHERE id=NEW.id AND crm_actor() IS NOT NULL;
    END;
  `);
  // База, созданная до форка: каждой сделке одна стартовая строка — текущий этап с даты создания сделки.
  if (fresh)
    db.exec(`
    INSERT INTO deal_stage_history (deal_id,to_pipeline_id,to_stage_id,to_stage_name,created_at)
    SELECT d.id, s.pipeline_id, s.id, s.name, d.created_at FROM deals d JOIN stages s ON s.id=d.stage_id
    WHERE NOT EXISTS (SELECT 1 FROM deal_stage_history h WHERE h.deal_id=d.id)
  `);
}
