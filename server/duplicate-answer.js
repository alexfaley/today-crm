// Ответ о дубле: форма получает 409 с найденной записью, путь без формы (API, загрузки,
// «Входящие») берёт найденную запись. Решение «дубль или нет» — server/duplicate-guard.js, права — server/access/policy.js.
import { db, entityEvent } from './core.js';
import { appendEmails, emailKeys, emailsOf, isDuplicateError, phoneKeys } from './duplicates.js';
import { dupKeys, editDuplicate, findDuplicate } from './duplicate-guard.js';
import { can, mayForceDuplicate, seeEntity } from './access/policy.js';
import { hiddenDuplicateKeys, present } from './access/present.js';

const TABLE = { contact: 'contacts', company: 'companies' };
const BY = {
  phone: 'тот же телефон',
  email: 'та же почта',
  inn: 'тот же ИНН',
  site: 'тот же сайт',
};
export const DUPLICATE_TEXT = {
  contact: 'Такой контакт уже есть',
  company: 'Такая компания уже есть',
  inn: 'Компания с таким ИНН уже есть',
};

// найденная запись для ответа: видимую сотрудник получает с названием (через скрытие полей роли), невидимую — только
// номер и ответственного (решение спецификации: «уже есть, ответственный — <имя>», привязать к сделке можно)
export function duplicateInfo(req, kind, hit) {
  const row = db
    .prepare(
      `SELECT e.id,e.name,u.name owner_name FROM ${TABLE[kind]} e LEFT JOIN users u ON u.id=e.owner_id WHERE e.id=?`,
    )
    .get(hit.id);
  // запись видна и совпала не по скрытому от роли телефону или почте: иначе ни номера, ни названия (номер невидимой
  // записи связывал бы разные догадки в одного человека; видимая без see.contact_details подтверждала бы скрытый номер)
  const visible = seeEntity(req, kind, hit.id) && !hiddenDuplicateKeys(req).includes(hit.by);
  return {
    kind,
    id: visible ? hit.id : null,
    by: hit.by,
    reason: BY[hit.by] || '',
    visible,
    name: visible ? present(req, kind, { id: row.id, name: row.name }).name : null,
    // совпадение по скрытому от роли ключу: и ответственного не называем (своё имя подтвердило бы скрытый номер)
    owner_name: hiddenDuplicateKeys(req).includes(hit.by) ? null : row.owner_name || null,
    // «Всё равно создать» — администратору в браузере
    force: mayForceDuplicate(req),
  };
}

export const sendDuplicate = (req, res, kind, hit) =>
  res.status(409).json({
    error: `${DUPLICATE_TEXT[kind]}: ${BY[hit.by] || 'совпадение'}`,
    duplicate: duplicateInfo(req, kind, hit),
  });

// новая запись из формы: совпадение — { hit } для ответа 409; { force: true } — «Всё равно создать» администратора,
// запись как намеренный дубль (duplicate_ok=1, запись в журнал записи)
// В форме сделки сотрудник может вместо нового выбрать найденный: { link: true } — «Привязать к сделке». Найденный
// берётся по тем же телефону и почте, что ввёл сотрудник, поэтому привязать можно и невидимый ему контакт (номер записи
// в запросе не нужен — по номерам не перебрать чужие)
export function checkNew(req, kind, draft, exceptId = null) {
  const hit = findDuplicate(db, kind, draft, { exceptId });
  if (!hit) return {};
  if (req.body?.link_duplicate === true) return { link: true, hit };
  if (req.body?.force_duplicate === true && mayForceDuplicate(req)) return { force: true, hit };
  return { hit };
}

// правка из формы: то же, совпадения до правки (накопленные дубли) не мешают
export function checkEdit(req, kind, id, before, after) {
  const hit = editDuplicate(db, kind, id, before, after);
  if (!hit) return {};
  if (req.body?.force_duplicate === true && mayForceDuplicate(req)) return { force: true, hit };
  return { hit };
}

// запись отменена базой (путь, который сам не проверил): текст для 409
export const duplicateErrorText = error => {
  const kind = String(error?.message || '').match(/\bDUPLICATE (contact|company|inn)\b/)?.[1];
  return DUPLICATE_TEXT[kind] || DUPLICATE_TEXT.contact;
};
export { isDuplicateError };
// предел «Почты 3» (с запятыми для четвёртой и следующих почт)
const EMAIL3_LIMIT = 500;

// Путь без формы («Входящие», загрузка, API) нашёл существующую запись: берёт её и дописывает новые значения
// («Дописывание»). Пустое поле запроса ничего не затирает, совпавшее значение не повторяется,
// второй телефон — в «Рабочий» или через запятую, вторая и третья почта — в «Почту 2» и «Почту 3». Дописывает только тот, кто видит
// запись, может её править и видит контактные данные; иначе запись только привязывается. Возврат — дописано ли.
export function adoptValues(req, kind, id, draft, userId) {
  if (!seeEntity(req, kind, id) || !can(req, 'contacts.edit') || !can(req, 'see.contact_details')) return false;
  const table = TABLE[kind];
  const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
  const have = new Set(dupKeys(kind, row.phone, row.work_phone, emailsOf(row), row.website));
  const set = {};
  const value = field => set[field] ?? row[field] ?? '';
  // значение, занятое третьей записью, не дописывается (иначе база отменит всю запись: загрузку, заявку, сделку)
  const taken = values =>
    !!findDuplicate(db, kind, { ...values, company_id: row.company_id, name: row.name }, { exceptId: id });
  for (const phone of [draft.phone, draft.work_phone].filter(Boolean)) {
    const keys = phoneKeys(phone).map(key => 'phone:' + key);
    if (!keys.length || keys.every(key => have.has(key)) || taken({ phone })) continue;
    keys.forEach(key => have.add(key));
    if (!value('phone')) set.phone = phone;
    else if (kind === 'contact' && !value('work_phone')) set.work_phone = phone;
    else set.phone = `${value('phone')}, ${phone}`;
  }
  // почт в карточке три («Почта», «Почта 2», «Почта 3»): новая идёт в первое пустое поле, четвёртая и дальше — через
  // запятую в «Почту 3»; что не влезло в предел поля, уходит примечанием
  const emails = emailKeys([draft.email, draft.email2, draft.email3].filter(Boolean).join(',')).filter(
    email => !have.has('email:' + email) && !taken({ email }),
  );
  let mails = appendEmails(row, []);
  const overflow = [];
  for (const email of emails) {
    const next = appendEmails(mails, [email]);
    if (next.email3.length > EMAIL3_LIMIT) overflow.push(email);
    else mails = next;
  }
  for (const field of ['email', 'email2', 'email3']) if (mails[field] !== (row[field] || '')) set[field] = mails[field];
  const extra = overflow.length ? `Другая почта: ${overflow.join(', ')}` : '';
  if (kind === 'company' && draft.website && !row.website && !taken({ website: draft.website }))
    set.website = draft.website;
  const fields = Object.keys(set).filter(
    field => String(set[field]).length <= (field === 'website' ? 255 : field === 'email3' ? EMAIL3_LIMIT : 254),
  );
  if (extra)
    db.prepare('INSERT INTO entity_notes (entity_type,entity_id,user_id,body) VALUES (?,?,?,?)').run(
      kind,
      id,
      userId,
      extra,
    );
  if (!fields.length) return !!extra;
  db.prepare(`UPDATE ${table} SET ${fields.map(field => `${field}=@${field}`).join(',')} WHERE id=@id`).run({
    ...Object.fromEntries(fields.map(field => [field, set[field]])),
    id,
  });
  entityEvent(kind, id, userId, `Дописано: ${fields.map(field => FIELD_TITLE[field]).join(', ')}`);
  return true;
}
// найденная запись привязана к сделке вместо новой: след в её журнале — ответственный видит, кто и откуда её взял
export const noteLinked = (kind, id, dealId, userId) =>
  entityEvent(
    kind,
    id,
    userId,
    `Привязан${kind === 'company' ? 'а' : ''} к сделке #${dealId}: тот же телефон, почта или ИНН`,
  );
const FIELD_TITLE = {
  phone: 'телефон',
  work_phone: 'рабочий телефон',
  email: 'почта',
  email2: 'почта 2',
  email3: 'почта 3',
  website: 'сайт',
};
