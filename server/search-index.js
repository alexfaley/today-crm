// today CRM: поисковый индекс контактов, компаний и сделок. У каждой записи одна строка индекса:
// имя, теги, свои поля — строчными, «ё» как «е»; поиск — instr() по этой строке на стороне SQLite, 10–20 мс
// на 100 000 записей. У контакта и компании ещё строка данных: вся запись вместе с телефонами (как записаны и одними
// цифрами), почтой и никами мессенджеров. Триггеры базы на изменения записей и их своих полей
// кладут запись в search_dirty — чистый SQL, поэтому срабатывают и когда базу пишут скрипты в обход сервера. Перед
// каждым поиском refresh() пересчитывает отмеченные записи; при смене SEARCH_INDEX_VERSION индекс строится заново.
import { MESSENGER_FIELD, maskDetails } from '../src/contact-details.js';
import { isWriting } from './write-state.js';

const SEARCH_INDEX_VERSION = 9;

// keys — поля, у слов которых в индексе ещё латинская основа (translitKey): «Нестле» ↔ «Nestle» (версия 6).
// Только названия: из почты и адресов основы дают ложные находки («Петрова» нашла бы ivan.petrov@…)
const ENTITIES = {
  contact: { table: 'contacts', fields: ['name', 'position', 'tags'], keys: ['name'] },
  company: { table: 'companies', fields: ['name', 'website', 'address', 'tags'], keys: ['name'] },
  deal: { table: 'deals', fields: ['name', 'source', 'tags'], keys: ['name'] },
  // длинные тексты — отдельными строками индекса (версия 2): их ищет только строка «Поиск и фильтр»
  // на доске сделок (server/deal-query.js), общий поиск по ним не ищет
  deal_text: { table: 'deals', fields: ['description', 'loss_reason'], custom: false },
  contact_notes: { table: 'contacts', fields: ['notes'], custom: false },
  company_notes: { table: 'companies', fields: ['notes'], custom: false },
  // версия 8 (жалоба: «тест» находил «…естественных наук»): слово запроса ищется с начала слова записи.
  // В строке индекса все знаки — пробелы, строка начинается с пробела, слово ищется фразой «␠слово» (indexText, anchored);
  // цифры (телефоны, ИНН) — подстрокой, как раньше
  // версия 5: у слов записи — вариант без знаков (squashedTokens)
  // версия 9: у контакта и компании ещё «Почта 2» и «Почта 3» (email2, email3) в строке данных
  // версия 4: у контакта ещё рабочий телефон (work_phone)
  // версия 3: примечания и переписка сделок, текст задач — тоже по индексу, без перебора
  // строк функцией на JavaScript. У примечаний и переписки нет корзины; задачи ищутся и в корзине — поэтому live: false
  note: { table: 'notes', fields: ['body'], custom: false, live: false },
  communication: { table: 'deal_communications', fields: ['subject', 'body'], custom: false, live: false },
  task: { table: 'tasks', fields: ['title'], custom: false, live: false },
  // версия 7: телефоны, почта и значения своих полей-мессенджеров (MESSENGER_FIELD)
  // ушли из строки записи в строку данных (of — тип записи). Строка данных — вся запись, как строка записи версии 6:
  // с названием, телефонами, почтой и всеми своими полями (поля и порядок — прежние). Её ищет только роль
  // с see.contact_details (searchTypesFor в server/access/present.js) и тогда вместо строки записи: слова запроса
  // в любом порядке находятся в одной строке («Пётр kanareyka»), ответ и скорость — как до версии 7. Роль без права
  // ищет строку записи; словарь опечаток не берёт ей слов, которые есть только в строках данных. Строку данных пишет
  // пересчёт записи (своих триггеров и отметок у неё нет). Код типа — номер ключа в ENTITIES, на него 4 бита rowid
  // search_fts: новые типы — только в конец
  contact_details: {
    table: 'contacts',
    fields: ['name', 'phone', 'work_phone', 'email', 'email2', 'email3', 'position', 'tags'],
    keys: ['name'],
    of: 'contact',
  },
  company_details: {
    table: 'companies',
    fields: ['name', 'phone', 'email', 'email2', 'email3', 'website', 'address', 'tags'],
    keys: ['name'],
    of: 'company',
  },
  // версия 8: строка одного названия — «совпало в названии» ставит контакт и компанию первыми в выдаче
  // поиска (server/search-run.js). Название как в строке записи: у роли без контактных данных имя-телефон скрыто
  contact_name: { table: 'contacts', fields: ['name'], keys: ['name'], of: 'contact', name: true },
  company_name: { table: 'companies', fields: ['name'], keys: ['name'], of: 'company', name: true },
};
// тип записи → тип её строки данных
const DETAILS = Object.fromEntries(
  Object.entries(ENTITIES)
    .filter(([, e]) => e.of && !e.name)
    .map(([type, e]) => [e.of, type]),
);
// таблица записей типа: находки одной таблицы — номера одних записей (server/deal-query.js собирает их по таблицам)
export const searchTable = type => ENTITIES[type]?.table;

export const searchNorm = value =>
  String(value ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');

const digits = value => String(value || '').replace(/\D/g, '');

// телефоны и номера одними цифрами, а одиннадцатизначные с 7 или 8 — ещё и без кода страны
const digitVariants = value => {
  const out = [];
  for (const chunk of String(value || '').match(/[\d+()][\d\s+()\-.]{2,}\d/g) || []) {
    const d = digits(chunk);
    if (d.length < 4) continue;
    out.push(d);
    if (d.length === 11 && (d[0] === '7' || d[0] === '8')) out.push(d.slice(1));
  }
  return out;
};

// у каждого слова записи — ещё вариант из одних букв и цифр (версия 5): «ivan.petrov@mail.ru» находится
// по «ivanpetrov», «Эко-Ферма» — по «экоферма», ООО «ЭкоФерма» — по «ооо экоферма»
const squash = value => String(value || '').replace(/[^\p{L}\p{N}]/gu, '');
const squashedTokens = text =>
  text
    .split(/\s+/)
    .map(token => [token, squash(token)])
    .filter(([token, short]) => short.length >= 2 && short !== token)
    .map(([, short]) => short);

// транслит: «Нестле» и «Nestle», «Яндекс» и «Yandex», «Кока-Кола» и «Coca-Cola» сводятся к одной
// латинской основе. Кириллица → латиница, затем похожие написания склеиваются: c перед e/i/y = s, иначе k; x = ks;
// ph = f; kh = h; q = k; w = v; y, j, i — одна буква; двойные буквы — одна. Знаки и диакритика отбрасываются.
const CYR = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'i',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'h',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'sh',
  ъ: '',
  ы: 'i',
  ь: '',
  э: 'e',
  ю: 'iu',
  я: 'ia',
};
export const translitKey = word =>
  [...searchNorm(word).normalize('NFD').replace(/\p{M}/gu, '')]
    .map(c => CYR[c] ?? c)
    .join('')
    .replace(/[^a-z0-9]/g, '')
    .replace(/sch/g, 'sh')
    .replace(/ch/g, '%')
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'h')
    .replace(/ck/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/q/g, 'k')
    .replace(/w/g, 'v')
    .replace(/tz/g, 'ts')
    .replace(/[yj]/g, 'i')
    .replace(/%/g, 'ch')
    .replace(/(.)\1+/g, '$1');
// основа в строке индекса — с меткой в начале: обычный поиск её не задевает, поиск по транслиту ищет с начала основы
export const KEY_MARK = '\u0001';
const MIN_KEY = 3;
const translitKeys = text =>
  [
    ...new Set(
      text
        .split(/[^\p{L}\p{N}]+/u)
        .filter(word => /\p{L}/u.test(word))
        .map(translitKey)
        .filter(key => key.length >= MIN_KEY),
    ),
  ].map(key => KEY_MARK + key);

// неверная раскладка: «Ytcnkt» — это «Нестле», набранное в английской раскладке, и наоборот
const EN = "qwertyuiop[]asdfghjkl;'zxcvbnm,.`",
  RU = 'йцукенгшщзхъфывапролджэячсмитьбюё';
const swapMap = (from, to) => Object.fromEntries([...from].map((c, i) => [c, to[i]]));
const EN_RU = swapMap(EN, RU),
  RU_EN = swapMap(RU, EN);
export const layoutSwap = word => {
  const chars = [...word];
  const map = chars.every(c => c in EN_RU || /\d/.test(c))
    ? EN_RU
    : chars.every(c => c in RU_EN || /\d/.test(c))
      ? RU_EN
      : null;
  if (!map || !chars.some(c => /\p{L}/u.test(c))) return null;
  const out = chars.map(c => map[c] ?? c).join('');
  return out === word ? null : out;
};

// строка индекса (версия 8): все знаки — пробелы, части записи разделены двумя пробелами (фраза из слов не склеивает
// соседние поля), строка начинается с пробела: слово записи всегда стоит после пробела. Вариант без знаков (squash)
// и латинские основы — тоже слова после пробела
const plain = value =>
  String(value || '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
export const indexText = (values, { keyValues = [] } = {}) => {
  const parts = values.map(v => String(v ?? '').trim()).filter(Boolean);
  const all = [...parts, ...parts.flatMap(digitVariants)].map(searchNorm);
  const extra = [...new Set(squashedTokens(all.join('\n')))];
  const lines = [all.map(plain).filter(Boolean).join('  ')];
  if (extra.length) lines.push(extra.join(' '));
  if (keyValues.length) {
    const k = translitKeys(searchNorm(keyValues.filter(Boolean).join(' ')));
    if (k.length) lines.push(k.join(' '));
  }
  return ' ' + lines.filter(Boolean).join('  ');
};

// запрос → слова (жалоба команды): запись найдена, если в ней есть каждое слово, в любом порядке.
// У слова срезаются «@», кавычки и знаки по краям; ссылка t.me/ник ищется как ник; «@» и точки внутри (почта) остаются.
const EDGE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const NICK_LINK = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//;
const MAX_WORDS = 8;
export const queryWords = text => {
  const out = [];
  for (const raw of String(text || '').split(/\s+/)) {
    const word = raw.replace(NICK_LINK, '').replace(EDGE, '');
    if (word && !out.includes(word)) out.push(word);
  }
  return out.slice(0, MAX_WORDS);
};
// варианты одного слова: как набрано, без знаков, цифры телефона
const wordVariants = word => {
  const out = [word];
  const short = squash(word);
  if (short.length >= 2 && !out.includes(short)) out.push(short);
  for (const d of digitVariants(word)) if (!out.includes(d)) out.push(d);
  return out;
};

// опечатки: 1 ошибка в слове от 4 букв, 2 — от 8; короче 4 букв и цифры — только точно
export const typoLimit = word => (/^[\d\s+()\-.]+$/.test(word) ? 0 : word.length >= 8 ? 2 : word.length >= 4 ? 1 : 0);
// расстояние Левенштейна с ранним выходом: больше limit — сразу limit + 1. Перестановка двух соседних букв — одна правка
// (Дамерау, «ма» ↔ «ам»): самая частая опечатка при быстром наборе («экосферам» не находил «ЭкоФерму»)
export const editDistance = (a, b, limit) => {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before = null,
    prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (before && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        cur[j] = Math.min(cur[j], before[j - 2] + 1);
      if (cur[j] < best) best = cur[j];
    }
    if (best > limit) return limit + 1;
    before = prev;
    prev = cur;
  }
  return prev[b.length];
};

// как вариант слова ищется в строке индекса (версия 8): слово — с начала слова записи (фраза «␠слово», знаки внутри —
// пробелы); цифры и знаки телефона — подстрокой; основа транслита уже с меткой в начале
const NUMERIC = /^[\d\s+()\-.]+$/;
export const anchored = v => {
  if (v.startsWith(KEY_MARK)) return v;
  const text = plain(v);
  return NUMERIC.test(v) ? text : ' ' + text;
};

// запрос → { text, digits }: digits — только для запросов, похожих на телефон (как в contains_search)
export const searchQuery = raw => {
  const text = searchNorm(String(raw || '').trim());
  let d = digits(text);
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
  const words = queryWords(text).map(wordVariants);
  return { text, digits: d.length >= 4 && /^[\d\s+()\-.]+$/.test(text) ? d : '', words, fuzzy: false };
};

// условие на колонку text индекса и его параметры: весь запрос целиком, телефон цифрами или каждое слово
// хотя бы одним вариантом. Параметры — @sq, @sqd и @sqw<i>_<j> (по одному на вариант слова)
export const searchCond = (sq, column = 'text') => {
  if (!sq.words.length) return `(instr(${column},@sq)>0 OR (@sqd<>'' AND instr(${column},@sqd)>0))`;
  const words = sq.words.map(
    (variants, i) => `(${variants.map((_, j) => `instr(${column},@sqw${i}_${j})>0`).join(' OR ')})`,
  );
  return `((@sqd<>'' AND instr(${column},@sqd)>0) OR (${words.join(' AND ')}))`;
};
export const searchParams = sq => {
  const p = { sq: sq.text, sqd: sq.digits, sqm: ftsMatch(sq), ...sq.hitParams };
  sq.words.forEach((variants, i) => variants.forEach((v, j) => (p[`sqw${i}_${j}`] = anchored(v))));
  return p;
};
// то же правило для строки на JavaScript (имена в task-query, entity-query): sqj — JSON слов с вариантами
export const wordsMatch = (raw, words) => {
  // В задачах и «Базе» это условие проверяет каждое имя. Для букв без знаков
  // хватает проверки начала слова. Если искомых букв нет даже в слитной строке,
  // ни один дополнительный вариант indexText не поможет (цифры букв не добавляют).
  if (words.length === 1 && words[0].every(v => /^\p{L}+$/u.test(v))) {
    const low = String(raw ?? '')
      .toLowerCase()
      .replace(/ё/g, 'е');
    const line = ' ' + plain(low);
    if (words[0].some(v => line.includes(' ' + v))) return true;
    const flat = squash(low);
    if (!words[0].some(v => flat.includes(v))) return false;
  }
  const line = indexText([raw]);
  return words.every(variants => variants.some(v => line.includes(anchored(v))));
};

// триграммный индекс FTS5 (скорость): instr() по строкам индекса — 35–80 мс на тип записи при 200 000
// сделок, на боевом железе в 12 раз дольше. search_fts хранит только триграммы строк search_index (без копии текста),
// rowid = id записи * 16 + код типа. Он отбирает кандидатов, а searchCond проверяет их как раньше, поэтому находки
// те же. Кандидаты должны покрывать всё, что найдёт searchCond: слово, у которого есть вариант короче трёх знаков,
// индекс не ищет (из условия «каждое слово» оно выпадает — кандидатов становится больше, не меньше); если так
// выпали все слова — перебор строк, как раньше. Весь запрос целиком отдельно не нужен: в нём есть каждое слово.
const TYPE_CODES = Object.fromEntries(Object.keys(ENTITIES).map((type, i) => [type, i]));
const ALL_TYPES = Object.keys(ENTITIES);
const typeCode = column =>
  `CASE ${column} ${Object.entries(TYPE_CODES)
    .map(([type, code]) => `WHEN '${type}' THEN ${code}`)
    .join(' ')} END`;
const MIN_GRAM = 3;
const gram = v => [...anchored(v)].length >= MIN_GRAM;
const phrase = v => `"${anchored(v).replace(/"/g, '""')}"`;
export const ftsMatch = sq => {
  const words = sq.words.filter(variants => variants.every(gram));
  if (!words.length) return '';
  const all = words.map(variants => `(${variants.map(phrase).join(' OR ')})`).join(' AND ');
  return sq.digits ? `${phrase(sq.digits)} OR (${all})` : all;
};

// триграммы точны, когда ни одно слово не выпало: фраза из триграмм находит ровно подстроку (case_sensitive 1),
// поэтому выражение MATCH — то же условие, что searchCond, и строки индекса проверять не нужно (частое слово
// «Сделка» — 200 000 проверок instr)
export const ftsExact = sq => !!ftsMatch(sq) && sq.words.every(variants => variants.every(gram));

// id найденных строк нужных типов — каждая строка индекса сама по себе
const rowHits = (types, sq) => {
  const codes = types.map(type => TYPE_CODES[type]).join(',');
  if (ftsExact(sq))
    return `SELECT rowid>>4 entity_id FROM search_fts WHERE search_fts MATCH @sqm AND (rowid&15) IN (${codes})`;
  const list = types.map(type => `'${type}'`).join(',');
  const fts = ftsMatch(sq)
    ? ` AND entity_id IN (SELECT rowid>>4 FROM search_fts WHERE search_fts MATCH @sqm AND (rowid&15) IN (${codes}))`
    : '';
  return `SELECT entity_id FROM search_index WHERE entity_type IN (${list})${fts} AND ${searchCond(sq)}`;
};

// строка данных — вся запись (версия 7): когда в списке и она, и строка записи, строку записи искать незачем
const searched = types => types.filter(type => !types.includes(DETAILS[type]));

// id найденных записей нужных типов (SELECT entity_id …); параметры — searchParams(sq). Строка данных находит свою
// запись: номера одной таблицы (searchTable)
export const searchHits = (types, sq) => {
  const list = searched(types);
  if (sq.hitParams && list.length && list.every(t => Object.hasOwn(sq.hitParams, 'sqids_' + t)))
    return list.map(t => `SELECT value entity_id FROM json_each(@sqids_${t})`).join(' UNION ALL ');
  return rowHits(list, sq);
};

// есть ли среди нужных типов хоть одна находка (перед опечатками): от триграмм к строке индекса, до первой
// подтверждённой — без списка всех кандидатов, который у частого слова («Сделка» — 200 000) стоил 0,4 с на каждый
// поиск. Типы — те же, что у самого поиска: находка в скрытой строке не должна менять ход опечаток
const TYPE_BY_CODE = `CASE f.rowid&15 ${Object.entries(TYPE_CODES)
  .map(([type, code]) => `WHEN ${code} THEN '${type}'`)
  .join(' ')} END`;
export const searchAnySql = (sq, types = ALL_TYPES) => {
  const list = searched(types);
  const codes = list.map(type => TYPE_CODES[type]).join(',');
  return ftsExact(sq)
    ? `SELECT 1 FROM search_fts f WHERE search_fts MATCH @sqm AND (f.rowid&15) IN (${codes}) LIMIT 1`
    : ftsMatch(sq)
      ? `SELECT 1 FROM search_fts f JOIN search_index si ON si.entity_type=${TYPE_BY_CODE} AND si.entity_id=f.rowid>>4 WHERE search_fts MATCH @sqm AND (f.rowid&15) IN (${codes}) AND ${searchCond(sq, 'si.text')} LIMIT 1`
      : `SELECT 1 FROM search_index WHERE entity_type IN (${list.map(type => `'${type}'`).join(',')}) AND ${searchCond(sq)} LIMIT 1`;
};

// находки нескольких типов разом → { тип записи: [id] }; находки строки данных — в списке её записи. При точных
// триграммах — одно чтение search_fts на все типы: у частого слова списки триграмм огромны, и чтение на каждый тип
// проходило их заново
export const searchHitsByType = (db, types, sq) => {
  const list = searched(types);
  const keyOf = type => ENTITIES[type].of ?? type;
  const out = Object.fromEntries(list.map(type => [keyOf(type), []]));
  const p = searchParams(sq);
  if (!ftsExact(sq)) {
    for (const type of list)
      out[keyOf(type)] = db
        .prepare(rowHits([type], sq))
        .pluck()
        .all(p);
    return out;
  }
  const byCode = new Map(list.map(type => [TYPE_CODES[type], out[keyOf(type)]]));
  const rows = db
    .prepare(
      `SELECT rowid FROM search_fts WHERE search_fts MATCH @sqm AND (rowid&15) IN (${[...byCode.keys()].join(',')})`,
    )
    .pluck()
    .all({ sqm: p.sqm });
  for (const rowid of rows) byCode.get(rowid % 16).push(Math.floor(rowid / 16));
  return out;
};

// найденные в названии (kind — 'contact' | 'company'): подзапрос entity_id по строке названия для ORDER BY выдачи;
// параметры — searchParams(sq). Слово без триграмм (одна буква, одна цифра) дало бы второй полный проход по
// search_index — для такого запроса null, и «название первым» пропускается
export const searchNameSql = (kind, sq) => (ftsExact(sq) ? rowHits([`${kind}_name`], sq) : null);

// условие «запись найдена»: alias.id есть в индексе с совпадением в строке одного из типов (тип записи и её строки
// данных, примечаний — searchTypesFor в server/access/present.js); параметры — searchParams(sq)
export const searchMatch = (types, idExpr, sq) => `${idExpr} IN (${searchHits(types, sq)})`;

export function createSearchIndex(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS search_index (entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, text TEXT NOT NULL DEFAULT '', PRIMARY KEY(entity_type,entity_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS search_dirty (entity_type TEXT NOT NULL, entity_id INTEGER NOT NULL, PRIMARY KEY(entity_type,entity_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const createFts = () =>
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(text, tokenize='trigram case_sensitive 1', content='', contentless_delete=1)",
    );
  // триграммы обновляют триггеры базы на строках индекса: их пишет и прежняя версия CRM после отката, и скрипты
  // в обход сервера. INSERT OR REPLACE не вызывает триггер удаления заменённой строки, поэтому вставка сама
  // убирает прежние триграммы той же записи
  const ftsRow = alias => `${alias}.entity_id*16 + ${typeCode(`${alias}.entity_type`)}`;
  const ftsTriggers = [
    [
      'trg_search_fts_insert',
      'AFTER INSERT ON search_index',
      `DELETE FROM search_fts WHERE rowid=${ftsRow('NEW')}; INSERT INTO search_fts (rowid,text) VALUES (${ftsRow('NEW')}, NEW.text);`,
    ],
    [
      'trg_search_fts_update',
      'AFTER UPDATE ON search_index',
      `DELETE FROM search_fts WHERE rowid=${ftsRow('OLD')}; DELETE FROM search_fts WHERE rowid=${ftsRow('NEW')}; INSERT INTO search_fts (rowid,text) VALUES (${ftsRow('NEW')}, NEW.text);`,
    ],
    ['trg_search_fts_delete', 'AFTER DELETE ON search_index', `DELETE FROM search_fts WHERE rowid=${ftsRow('OLD')};`],
  ];
  const ftsTriggerSql = ([name, when, body]) => `CREATE TRIGGER ${name} ${when} BEGIN ${body} END`;
  // новая версия индекса (SEARCH_INDEX_VERSION): строки и триграммы — заново. Триггеры триграмм снимаются до очистки:
  // иначе DELETE удалял бы триграммы по одной строке (на 200 000 сделок — миллион с лишним удалений), а таблицу
  // триграмм проще создать пустой
  const version = db.prepare("SELECT value FROM search_meta WHERE key='version'").get()?.value;
  const rebuild = Number(version) !== SEARCH_INDEX_VERSION;
  if (rebuild)
    db.transaction(() => {
      for (const [name] of ftsTriggers) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      db.exec('DELETE FROM search_index; DROP TABLE IF EXISTS search_fts');
      for (const [type, { table, of }] of Object.entries(ENTITIES))
        if (!of)
          db.prepare(
            `INSERT OR IGNORE INTO search_dirty (entity_type,entity_id) SELECT '${type}',id FROM ${table}`,
          ).run();
      db.prepare("INSERT OR REPLACE INTO search_meta (key,value) VALUES ('version',?)").run(
        String(SEARCH_INDEX_VERSION),
      );
    })();
  // триграммы без триггеров (новая база, база прежней версии или версии без триггеров) или с триггерами прежнего
  // набора типов (до версии 7 у строк данных не было кода) — собрать из строк индекса
  const triggersThere = db
    .prepare(
      `SELECT sql FROM sqlite_master WHERE type='trigger' AND name IN (${ftsTriggers.map(([name]) => `'${name}'`).join(',')})`,
    )
    .pluck()
    .all();
  const current = new Set(ftsTriggers.map(ftsTriggerSql));
  if (triggersThere.length !== ftsTriggers.length || !triggersThere.every(sql => current.has(sql))) {
    db.exec('DROP TABLE IF EXISTS search_fts');
    createFts();
    db.exec(`INSERT INTO search_fts (rowid,text) SELECT ${ftsRow('search_index')}, text FROM search_index`);
    for (const trigger of ftsTriggers) db.exec(`DROP TRIGGER IF EXISTS ${trigger[0]}; ${ftsTriggerSql(trigger)};`);
  }
  // отметка «пересчитать»: без INSERT OR IGNORE — политика конфликта внешнего запроса (OR REPLACE, OR ABORT)
  // перебивает политику внутри триггера, поэтому проверяем «уже отмечено» сами
  const mark = (type, id) =>
    `INSERT INTO search_dirty (entity_type,entity_id) SELECT ${type},${id} WHERE NOT EXISTS (SELECT 1 FROM search_dirty WHERE entity_type=${type} AND entity_id=${id});`;
  const markCustom = id =>
    `INSERT INTO search_dirty (entity_type,entity_id) SELECT f.entity_type,${id} FROM custom_fields f WHERE f.id=${id.replace('entity_id', 'field_id')}
      AND NOT EXISTS (SELECT 1 FROM search_dirty WHERE entity_type=f.entity_type AND entity_id=${id});`;
  const triggers = [];
  // строку данных пересчитывает отметка её записи — своих триггеров у неё нет
  for (const [type, { table, of }] of Object.entries(ENTITIES))
    if (!of)
      triggers.push(
        [`trg_search_${type}_insert`, `AFTER INSERT ON ${table}`, mark(`'${type}'`, 'NEW.id')],
        [`trg_search_${type}_update`, `AFTER UPDATE ON ${table}`, mark(`'${type}'`, 'NEW.id')],
        [`trg_search_${type}_delete`, `AFTER DELETE ON ${table}`, mark(`'${type}'`, 'OLD.id')],
      );
  triggers.push(
    ['trg_search_custom_insert', 'AFTER INSERT ON custom_field_values', markCustom('NEW.entity_id')],
    ['trg_search_custom_update', 'AFTER UPDATE ON custom_field_values', markCustom('NEW.entity_id')],
    ['trg_search_custom_delete', 'AFTER DELETE ON custom_field_values', markCustom('OLD.entity_id')],
    // поле переименовали: его значения могли перейти из строки записи в строку данных (стало «Telegram») или обратно
    [
      'trg_search_custom_rename',
      "AFTER UPDATE OF name ON custom_fields WHEN NEW.name IS NOT OLD.name AND NEW.entity_type IN ('contact','company')",
      `INSERT INTO search_dirty (entity_type,entity_id) SELECT NEW.entity_type,v.entity_id FROM custom_field_values v WHERE v.field_id=NEW.id
        AND NOT EXISTS (SELECT 1 FROM search_dirty WHERE entity_type=NEW.entity_type AND entity_id=v.entity_id);`,
    ],
  );
  for (const [name, when, body] of triggers)
    db.exec(`DROP TRIGGER IF EXISTS ${name}; CREATE TRIGGER ${name} ${when} BEGIN ${body} END;`);

  const take = db.prepare('SELECT entity_type,entity_id FROM search_dirty LIMIT 2000');
  const forget = db.prepare('DELETE FROM search_dirty WHERE entity_type=? AND entity_id=?');
  const dropText = db.prepare('DELETE FROM search_index WHERE entity_type=? AND entity_id=?');
  const putText = db.prepare('INSERT OR REPLACE INTO search_index (entity_type,entity_id,text) VALUES (?,?,?)');
  const drop = (type, id) => dropText.run(type, id);
  const put = (type, id, text) => putText.run(type, id, text);
  // запись со строкой данных читается одним запросом: поля записи и поля строки данных
  const row = Object.fromEntries(
    Object.entries(ENTITIES)
      .filter(([, { of }]) => !of)
      .map(([type, { table, fields, live }]) => [
        type,
        db.prepare(
          `SELECT ${[...new Set([...fields, ...(DETAILS[type] ? ENTITIES[DETAILS[type]].fields : [])])].join(',')} FROM ${table} WHERE id=?${live === false ? '' : ' AND deleted_at IS NULL'}`,
        ),
      ]),
  );
  const custom = db.prepare(
    "SELECT f.name,v.value FROM custom_field_values v JOIN custom_fields f ON f.id=v.field_id WHERE f.entity_type=? AND v.entity_id=? AND v.value<>''",
  );
  const pending = db.prepare('SELECT 1 FROM search_dirty LIMIT 1');
  // одна запись: строка записи без контактных данных и (у контакта и компании) строка данных — вся запись
  const reindex = (type, id) => {
    const fields = row[type]?.get(id);
    const details = DETAILS[type];
    if (!fields) {
      drop(type, id);
      if (details) {
        drop(details, id);
        drop(`${type}_name`, id);
      }
      return;
    }
    const own = ENTITIES[type].custom === false ? [] : custom.all(type, id);
    const messenger = v => !!details && MESSENGER_FIELD.test(v.name);
    // строка записи контакта и компании — без контактных данных и в имени: контакт без имени называется телефоном
    // или почтой (быстрая сделка, принятие заявки), роль без права видит его «скрыто» (present.js) — так и в индексе,
    // вместе с латинской основой. Строка данных хранит имя как есть
    const shown = field => (details && field === 'name' ? maskDetails(fields[field]) : fields[field]);
    put(
      type,
      id,
      indexText([...ENTITIES[type].fields.map(shown), ...own.filter(v => !messenger(v)).map(v => v.value)], {
        keyValues: (ENTITIES[type].keys || []).map(shown),
      }),
    );
    if (details) put(`${type}_name`, id, indexText([shown('name')], { keyValues: [shown('name')] }));
    // строка данных — у каждой записи, даже без телефонов и почты: роль с правом ищет только её
    if (details)
      put(
        details,
        id,
        indexText([...ENTITIES[details].fields.map(field => fields[field]), ...own.map(v => v.value)], {
          keyValues: ENTITIES[details].keys.map(key => fields[key]),
        }),
      );
  };
  // пересчитать отмеченные записи; удалённые (в корзине) из индекса уходят. Отметка строки данных (её ставит разве что
  // скрипт в обход сервера) пересчитывает её запись
  const refresh = () => {
    // пока поток загрузки держит базу, пересчёт упёрся бы в блокировку записи: отметки подождут конца загрузки
    if (isWriting() || !pending.get()) return 0;
    let done = 0;
    for (;;) {
      const batch = take.all();
      if (!batch.length) break;
      db.transaction(() => {
        for (const { entity_type: type, entity_id: id } of batch) {
          forget.run(type, id);
          reindex(ENTITIES[type]?.of ?? type, id);
        }
      })();
      done += batch.length;
    }
    return done;
  };
  refresh();
  // один кусок пересчёта (по умолчанию 500 записей, около 25 мс): после большой загрузки отметки разбирает фоновый
  // проход кусками с отдачей цикла событий (server/import-runtime.js), а не первый поиск за одну секунду
  const takeSome = db.prepare('SELECT entity_type,entity_id FROM search_dirty LIMIT ?');
  const refreshSlice = (limit = 500) => {
    if (isWriting() || !pending.get()) return 0;
    const batch = takeSome.all(limit);
    db.transaction(() => {
      for (const { entity_type: type, entity_id: id } of batch) {
        forget.run(type, id);
        reindex(ENTITIES[type]?.of ?? type, id);
      }
    })();
    return batch.length;
  };

  const withTypos = (sq, types) => {
    const result = withSearchTypos(db, sq, types);
    if (!types?.includes('deal_text') || !result.fuzzy || !ftsExact(result)) return result;
    // В списке сделок шесть веток связей читают одни триграммы для счётчика
    // и ещё раз для страницы. Передаём номера одним набором параметров.
    // Держим до 32 тысяч номеров (менее 640 КиБ даже при 19 цифрах на номер).
    // Если не помещаются, возвращаемся к полным подзапросам без обрезки выдачи.
    const list = searched(types);
    const codes = list.map(t => TYPE_CODES[t]).join(',');
    const rows = db
      .prepare(
        `SELECT code, json_group_array(id) ids, count(*) n FROM (
      SELECT rowid&15 code,rowid>>4 id FROM search_fts
      WHERE search_fts MATCH ? AND (rowid&15) IN (${codes}) LIMIT 32769 OFFSET 0
    ) GROUP BY code`,
      )
      .all(ftsMatch(result));
    if (rows.reduce((n, r) => n + r.n, 0) > 32768) return result;
    const hitParams = Object.fromEntries(list.map(t => ['sqids_' + t, '[]']));
    for (const { code, ids } of rows) hitParams['sqids_' + ALL_TYPES[code]] = ids;
    return { ...result, hitParams };
  };
  return { refresh, refreshSlice, withTypos };
}

// Для одной ошибки делим слово на две части, для двух — на три. Хотя бы одна часть цела.
// Перестановка на границе портит сразу две части: добавляем крайний кусок с обменом букв.
// Пробел или метка основы входит в первую триграмму. У первой буквы тоже возможна ошибка.
function typoProbes(db, word, limit, mark) {
  const text = mark + word;
  const cut = Math.floor(text.length / (limit + 1));
  const probes = new Set();
  const add = part => {
    if ([...part].length >= MIN_GRAM) probes.add(part);
  };
  if (limit === 1 && text.length >= 12) {
    // У почты один домен есть у тысяч записей. Убираем по три знака с шагом два
    // (перестановка тоже попадает в окно), требуем совпадения обеих оставшихся частей.
    for (let i = 1; i < text.length; i += 2) {
      const parts = [text.slice(0, i), text.slice(i + 3)].filter(p => [...p].length >= MIN_GRAM);
      if (parts.length) probes.add(parts.map(p => '"' + p + '"').join(' AND '));
    }
    return [...probes].join(' OR ');
  }
  if (text.length === 5) {
    // Четыре буквы. При замене второй остаются две пары. Достраиваем первую пару до
    // триграммы по словарю FTS (только начала на эту букву), проверяем всю четвёрку.
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.search_grams USING fts5vocab(main, search_fts, 'row')");
    const first = text.slice(0, 2);
    const stems = db.prepare('SELECT term FROM search_grams WHERE term>=? AND term<?').pluck();
    for (const stem of stems.iterate(first, first + '\u{10ffff}')) add(stem + text.slice(3));
    add(text.slice(0, 3));
    add(text.slice(2));
    add(first + text.slice(3));
    add(mark + word[1] + word[0] + word.slice(2));
    add(first + word[2] + word[1] + word[3]);
  } else {
    add(text.slice(0, cut));
    if (limit === 2) add(text.slice(cut, 2 * cut));
    const last = limit * cut;
    add(text.slice(last));
    add(
      limit === 1
        ? text.slice(0, cut - 1) + text[cut] + text[cut - 1] + text.slice(cut + 1)
        : text.slice(0, cut - 1) + text[cut],
    );
    if (limit === 2) add(text[last - 1] + text.slice(last + 1));
  }
  return [...probes].map(p => '"' + p.replace(/"/g, '""') + '"').join(' OR ');
}

// Один бюджет на весь подбор: у «exomple» на 200 000 сделок было 190 000
// разборов строк за 708 мс. Смотрим не более 128 строк и 4096 слов (в индексе
// есть длинные примечания). Из двух концов FTS берём поровну, иначе за частым
// началом не видно новых записей. По исчерпании остаются лучшие найденные варианты.
// Лимит относится к подбору, выдача по найденным словам по-прежнему полная.
const TYPO_ROWS = 128,
  TYPO_WORDS = 4096;

function* candidates(db, sql, match, budget) {
  const part = Math.ceil(budget.rows / 2);
  if (!part || !budget.words) return;
  for (const order of ['ASC', 'DESC']) {
    let count = 0;
    for (const row of db.prepare(sql + ' ORDER BY f.rowid ' + order).iterate(match)) {
      budget.rows--;
      yield row;
      if (!budget.rows || !budget.words) return;
      if (++count === part) break;
    }
    if (count < part) return;
  }
}

// Берём только строки разрешённых типов с целой частью слова. Полный словарь на каждую
// правку читался в основном потоке, включая переписку и данные, которых роль не видит.
function similarWords(db, types, word, budget, { key = false, context = '', limit = typoLimit(word) } = {}) {
  if (!limit || !budget.rows || !budget.words) return [];
  if (limit === 2 && word.length >= 11) {
    const closest = similarWords(db, types, word, budget, { key, context, limit: 1 });
    if (closest.length) return closest;
  }
  const match = typoProbes(db, word, limit, key ? KEY_MARK : ' ');
  if (!match) return [];
  const codes = searched(types)
    .map(type => TYPE_CODES[type])
    .join(',');
  const sql = `SELECT si.text FROM search_fts f CROSS JOIN search_index si
      ON si.entity_type=${TYPE_BY_CODE} AND si.entity_id=f.rowid>>4
      WHERE search_fts MATCH ? AND (f.rowid&15) IN (${codes})`;
  // Повторяющиеся имена сравниваем один раз.
  const best = new Set(),
    seen = new Set();
  let min = Infinity;
  for (const { text } of candidates(db, sql, context ? `(${match}) AND (${context})` : match, budget)) {
    for (const [raw] of text.matchAll(/[^ ]+/g)) {
      if (!budget.words) break;
      budget.words--;
      if (key !== raw.startsWith(KEY_MARK) || seen.has(raw)) continue;
      const token = key ? raw.slice(1) : raw;
      if (token.length < 3 || token.length < word.length - limit) continue;
      if (/^\d+$/.test(token)) continue;
      seen.add(raw);
      const distance = editDistance(word, token, limit);
      const prefix =
        distance > limit &&
        token.length > word.length &&
        editDistance(word, token.slice(0, word.length), limit) <= limit;
      if (distance > limit && !prefix) continue;
      // Полное слово после исправления важнее похожего начала длинного слова.
      const score = prefix ? limit + 1 : distance;
      if (score < min) {
        best.clear();
        min = score;
      }
      if (score === min && best.size < 12) best.add(raw);
    }
  }
  return [...best];
}

// По первичному ключу сверяем именно телефоны, чтобы ИНН не стал подсказкой.
function similarPhones(db, types, number, budget) {
  // Префикс 4951 может быть у всех компаний. Вместе с ним ищем и конец
  // номера, пропуская по три цифры. На границах проверяем перестановку явно.
  const text = ' ' + number;
  const probes = [];
  for (let i = 1; i < text.length; i += 3) {
    const parts = [text.slice(0, i), text.slice(i + 3)].filter(p => p.length >= MIN_GRAM);
    probes.push(parts.map(p => '"' + p + '"').join(' AND '));
    if (i > 1 && text[i] !== text[i - 1])
      probes.push('"' + text.slice(0, i - 1) + text[i] + text[i - 1] + text.slice(i + 1) + '"');
  }
  const match = probes.join(' OR ');
  const found = new Set();
  const details = types.filter(type => type.endsWith('_details'));
  if (!details.length) return [];
  // Контакты и компании делят один проход FTS и один предел на запрос.
  const columns = details.flatMap(t =>
    t === 'contact_details' ? ['contacts.phone phone', 'contacts.work_phone'] : ['companies.phone company_phone'],
  );
  const joins = details.map(t => {
    const { table } = ENTITIES[t];
    return `LEFT JOIN ${table} ON (f.rowid&15)=${TYPE_CODES[t]} AND ${table}.id=f.rowid>>4`;
  });
  const sql = `SELECT ${columns.join(',')} FROM search_fts f ${joins.join(' ')}
    WHERE search_fts MATCH ? AND (f.rowid&15) IN (${details.map(t => TYPE_CODES[t]).join(',')})`;
  for (const row of candidates(db, sql, match, budget))
    for (const value of Object.values(row))
      for (const candidate of digitVariants(value))
        if (candidate.length === number.length && editDistance(number, candidate, 1) === 1) found.add(candidate);
  return [...found];
}

const LOOKALIKES = swapMap('acekmoptxybh', 'асекмортхувн');
const cyrillic = word => (/[а-я]/.test(word) ? word.replace(/[a-z]/g, c => LOOKALIKES[c] ?? c) : word);

export function withSearchTypos(db, sq, types = ALL_TYPES) {
  const anyHit = parsed => !!db.prepare(searchAnySql(parsed, types)).get(searchParams(parsed));
  if (!sq.words.length || (sq.digits && sq.digits.length !== 10)) return sq;
  // Цифры в почте могли сами по себе найти тысячи записей и выключить опечатки.
  // Если адрес есть, оставляем исходный точный ответ целиком.
  const strict = {
    ...sq,
    words: sq.words.map(variants => (variants[0].includes('@') ? variants.filter(v => !NUMERIC.test(v)) : variants)),
  };
  if (anyHit(strict)) return sq;
  sq = strict;
  const budget = { rows: TYPO_ROWS, words: TYPO_WORDS };
  if (sq.digits) {
    // Одна замена или перестановка только у полного номера без точного совпадения.
    const numbers = similarPhones(db, types, sq.digits, budget);
    return numbers.length ? { ...sq, digits: '', words: [numbers], fuzzy: true } : sq;
  }
  const expand = alternatives => ({
    ...sq,
    fuzzy: true,
    words: sq.words.map((variants, i) => [...new Set([...variants, ...alternatives(variants[0], i)])]),
  });
  // Сначала точное исправление раскладки и букв-двойников. Иначе «руддщ» вместе с Hello
  // находит тысячи записей по похожей латинской основе.
  const rawWords = sq.text.split(/\s+/);
  // Скобка в «[jkjl» — это «х», а запятая в «ghbdtn,» может быть и знаком препинания.
  const swaps = sq.words.map(([w]) => {
    const raw = rawWords.find(raw => raw.replace(EDGE, '') === w);
    return [...new Set([layoutSwap(w), raw && raw !== w && layoutSwap(raw)].filter(v => v && squash(v)))];
  });
  const layout = expand((word, i) => [cyrillic(word), ...swaps[i].flatMap(wordVariants)]);
  if (anyHit(layout)) return layout;
  // При одной ошибке остальные слова ограничивают отбор сразу в FTS. Имя
  // может существовать у другой фамилии, поэтому проверяем сочетание.
  const context = sq.words.map((_, i) => ftsMatch({ ...sq, words: sq.words.filter((_, j) => i !== j) }));
  const fuzzy = expand((word, i) => similarWords(db, types, squash(cyrillic(word)), budget, { context: context[i] }));
  if (anyHit(fuzzy)) return fuzzy;
  // Основы — только для названий. Почту сравниваем со слитным вариантом адреса выше.
  const keys = sq.words.map(([word], i) =>
    word.includes('@') ? [] : [word, ...swaps[i]].map(translitKey).filter(k => k.length >= MIN_KEY),
  );
  const translit = expand((_, i) => [...layout.words[i], ...keys[i].map(k => KEY_MARK + k)]);
  if (anyHit(translit)) return translit;
  const similar = expand((_, i) => [
    ...translit.words[i],
    ...keys[i].flatMap(k => similarWords(db, types, k, budget, { key: true, context: context[i] })),
  ]);
  return anyHit(similar) ? similar : sq;
}

// функция SQL contains_search (основной поток — server/core.js, поток отчётов — server/heavy-worker.js): часть текста,
// «е» и «ё» не различаются, слова в любом порядке, номер телефона в любом написании — «9000000» найдёт «+7 900 000-00-00»
const searchDigits = value => String(value || '').replace(/\D/g, '');
const startsWord = (text, word) => {
  if (NUMERIC.test(word)) return text.includes(word);
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1))
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1])) return true;
  return false;
};
// разбор запроса — один раз на запрос, а не на строку (SQL зовёт функцию на каждую строку журнала)
let lastWanted = null,
  parsedQuery = null;
const parseWanted = wanted => {
  if (wanted === lastWanted && parsedQuery) return parsedQuery;
  const query = String(wanted || '')
    .trim()
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');
  const words = queryWords(searchNorm(query));
  let d = searchDigits(query);
  // «8 900 …» и «+7 900 …» — один номер: ищем по десяти цифрам без кода страны
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
  lastWanted = wanted;
  parsedQuery = {
    query,
    words,
    squashed: words.map(squash),
    variants: words.map(w => wordVariants(w).filter(v => v === w || v === squash(w))),
    digits: d.length >= 4 && /^[\d\s+()\-.]+$/.test(query) ? d : '',
  };
  return parsedQuery;
};
// тег записи в списке тегов через запятую, без учёта регистра — функция SQL has_entity_tag основного потока и потока отчётов
export const hasEntityTag = (raw, wanted) => {
  const want = String(wanted || '')
    .trim()
    .toLocaleLowerCase('ru-RU');
  return String(raw || '')
    .split(',')
    .some(tag => tag.trim().toLocaleLowerCase('ru-RU') === want)
    ? 1
    : 0;
};
// 1, если в after есть тег, которого не было в before (без учёта регистра) — функция SQL tags_diff событий API v4
// (server/api-v4.js) в основном потоке и в потоке отчётов
export const tagsDiff = (before, after) => {
  const names = raw =>
    String(raw || '')
      .split(',')
      .map(t => t.trim().toLocaleLowerCase('ru'))
      .filter(Boolean);
  const had = new Set(names(before));
  return names(after).some(t => !had.has(t)) ? 1 : 0;
};
export function containsSearch(raw, wanted) {
  const { query, words, squashed, variants, digits: d } = parseWanted(wanted);
  if (!query) return 0;
  const text = String(raw || '')
    .toLocaleLowerCase('ru-RU')
    .replace(/ё/g, 'е');
  if (!words.length && text.includes(query)) return 1;
  // слова в любом порядке, «@» и знаки по краям не мешают; слово — с начала слова записи, цифры — подстрокой
  if (words.length) {
    // быстрый путь (журнал и история перебирают много строк): каждое слово стоит в тексте с начала слова
    if (words.every(w => text.includes(w)) && words.every(w => startsWord(text, w))) return 1;
    // без полной сборки строки: слова без знаков должны стоять в тексте хотя бы слитно. Точный вердикт — wordsMatch
    const flat = text.replace(/[^\p{L}\p{N}]/gu, '');
    if (squashed.every(w => !w || flat.includes(w)) && wordsMatch(text, variants)) return 1;
  }
  return d && searchDigits(text).includes(d) ? 1 : 0;
}
