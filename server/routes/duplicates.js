// Маршруты: дубли контактов и компаний — поиск, «это разные», слияние, история и откат (server/duplicates.js)
import {
  db,
  fail,
  int,
  can,
  activeUserExists,
  entityAllowed,
  entityEvent,
  customValueError,
  value,
  undo,
  duplicates,
} from '../core.js';
import { need, signedIn } from '../access/route-access.js';
import {
  entityListSql,
  mayPlaceEntityOwner,
  entityOwnerDeniedText,
  seeEntity,
  seenEntityIds,
  visibilityOf,
} from '../access/policy.js';
import { hiddenDuplicateKeys, presentAllWith } from '../access/present.js';
import { isInnField, mergeDuplicate } from '../duplicate-guard.js';
import { sendDuplicate } from '../duplicate-answer.js';
import { langOf } from '../undo.js';
import { translate } from '../../src/i18n.js';

// карточки сравнения контактов: компания контакта — номером и названием, только если видна (чужая или в корзине —
// пусто, как в карточке контакта). Компании одним запросом на весь ответ
function companyIfSeen(req, kind, items) {
  if (kind !== 'contact') return item => item;
  const seen = seenEntityIds(req, 'company', items.map(item => item.company_id).filter(Boolean));
  return item =>
    item.company_id && !seen.has(item.company_id) ? { ...item, company_id: null, company_name: null } : item;
}

const KINDS = ['contact', 'company'];
const idList = (input, max) =>
  Array.isArray(input) &&
  input.length >= 1 &&
  input.length <= max &&
  input.every(id => Number.isInteger(id) && id > 0) &&
  new Set(input).size === input.length;

export default function registerDuplicatesRoutes(app) {
  // группы похожих записей среди видимых сотруднику; без see.contact_details — не по телефону и почте,
  // карточки сравнения — без скрытых от роли полей
  app.get('/api/duplicates', signedIn, (req, res) => {
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) return fail(res, 400, 'Неизвестный тип записи');
    if (!can(req, 'contacts.edit')) return fail(res, 403, 'Нет прав на это действие');
    const vis = visibilityOf(req);
    const groups = duplicates.groups(kind, entityListSql(req, kind, 'e'), hiddenDuplicateKeys(req));
    const shown = companyIfSeen(
      req,
      kind,
      groups.flatMap(group => group.items),
    );
    res.json(groups.map(group => ({ ...group, items: presentAllWith(vis, kind, group.items.map(shown)) })));
  });

  // при создании: есть ли уже похожая запись
  app.get('/api/duplicates/similar', signedIn, (req, res) => {
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) return fail(res, 400, 'Неизвестный тип записи');
    const draft = {
      name: value(req.query.name, 255) || '',
      phone: value(req.query.phone, 80) || '',
      email: value(req.query.email, 254) || '',
      website: value(req.query.website, 255) || '',
      company_id: int(req.query.company_id),
      inn: value(req.query.inn, 20) || '',
    };
    // компания, которой читатель не видит, — как несуществующая: иначе пара «компания + имя» подтверждала бы номер
    // скрытой компании по видимому контакту с тем же именем
    if (draft.company_id && !entityAllowed(req, 'company', draft.company_id)) draft.company_id = 0;
    const found = duplicates.similar(
      kind,
      draft,
      entityListSql(req, kind, 'e'),
      int(req.query.except),
      hiddenDuplicateKeys(req),
    );
    res.json(presentAllWith(visibilityOf(req), kind, found));
  });

  // «это разные записи»: группа больше не показывается
  app.post('/api/duplicates/dismiss', need('contacts.edit'), (req, res) => {
    const { kind, ids } = req.body;
    if (!KINDS.includes(kind) || !idList(ids, 20)) return fail(res, 400, 'Проверьте записи');
    if (ids.some(id => !entityAllowed(req, kind, id))) return fail(res, 404, 'Одна из записей не найдена');
    duplicates.dismiss(kind, ids, req.user.id);
    res.json({ ok: true });
  });

  // объединение выбирает значения телефонов и почт всех записей — только с see.contact_details
  app.post('/api/merge', need('contacts.edit', 'see.contact_details'), (req, res) => {
    const { kind, target_id: targetId, source_ids: sourceIds, values = {}, custom = {} } = req.body;
    if (!KINDS.includes(kind) || !Number.isInteger(targetId) || !idList(sourceIds, 10) || sourceIds.includes(targetId))
      return fail(res, 400, 'Выберите главную запись и от 1 до 10 записей, которые к ней присоединить');
    if (!can(req, 'contacts.edit') || !can(req, 'contacts.delete'))
      return fail(res, 403, 'Объединять может сотрудник с правом изменять и удалять записи');
    if ([targetId, ...sourceIds].some(id => !entityAllowed(req, kind, id)))
      return fail(res, 404, 'Одна из записей не найдена');

    // итоговые значения главной записи
    const saved = {};
    for (const field of duplicates.FIELDS[kind]) {
      const input = values[field];
      if (field === 'owner_id' || field === 'company_id') {
        const id = input === null || input === '' || input === undefined ? null : int(input);
        if (input && !id) return fail(res, 400, 'Проверьте значения полей');
        saved[field] = id;
        continue;
      }
      if (input != null && typeof input !== 'string') return fail(res, 400, 'Проверьте значения полей');
      const text = (input || '').trim();
      if (text.length > duplicates.LIMITS[field]) return fail(res, 400, 'Слишком длинное значение');
      saved[field] = text;
    }
    if (!saved.name) return fail(res, 400, 'Укажите название');
    // ответственный остаётся тем, кто уже стоит в главной записи (даже отключённый); другой — включённый сотрудник
    // и по тем же правилам, что при правке записи: отключённый ответственный присоединяемой записи не переходит
    const keep = db
      .prepare(`SELECT owner_id FROM ${kind === 'contact' ? 'contacts' : 'companies'} WHERE id=?`)
      .get(targetId)?.owner_id;
    if (saved.owner_id && !activeUserExists(saved.owner_id, keep)) return fail(res, 400, 'Ответственный не найден');
    if (!mayPlaceEntityOwner(req, saved.owner_id, keep)) return fail(res, 403, entityOwnerDeniedText());
    // компания главного контакта, которой читатель не видит (чужая или в корзине), приходит ему в карточках пустой:
    // пустое значение её не отвязывает — связь остаётся, как при правке контакта. Присланный номер проверяется как обычно
    const hiddenCompany =
      kind === 'contact' && !saved.company_id
        ? db.prepare('SELECT company_id FROM contacts WHERE id=?').pluck().get(targetId)
        : null;
    if (hiddenCompany && !entityAllowed(req, 'company', hiddenCompany)) saved.company_id = hiddenCompany;
    else if (saved.company_id && !entityAllowed(req, 'company', saved.company_id))
      return fail(res, 400, 'Компания не найдена');
    if (typeof custom !== 'object' || Array.isArray(custom)) return fail(res, 400, 'Проверьте дополнительные поля');
    const fields = new Map(
      db
        .prepare('SELECT * FROM custom_fields WHERE entity_type=?')
        .all(kind)
        .map(field => [String(field.id), field]),
    );
    for (const [fieldId, fieldValue] of Object.entries(custom)) {
      const field = fields.get(fieldId);
      if (!field || typeof fieldValue !== 'string' || fieldValue.length > 1000)
        return fail(res, 400, 'Проверьте дополнительные поля');
      // значение, которое уже лежит в одной из сливаемых записей, заново строгими правилами не проверяется: проверяется только
      // то, что прислал человек (старые данные не должны мешать слиянию)
      const stored = db
        .prepare(
          `SELECT 1 FROM custom_field_values WHERE field_id=? AND value=? AND entity_id IN (SELECT value FROM json_each(?))`,
        )
        .get(field.id, fieldValue.trim(), JSON.stringify([targetId, ...sourceIds]));
      const error = !stored && fieldValue.trim() && customValueError(field, fieldValue.trim());
      if (error) return fail(res, 400, error);
    }
    const trimmed = Object.fromEntries(Object.entries(custom).map(([id, text]) => [id, text.trim()]));
    // итоговые телефон, почта, сайт, ИНН не должны совпасть с записью вне слияния, если такого совпадения не было ни у
    // одной из сливаемых (иначе слияние заводило бы дубль в обход «Всё равно создать» администратора)
    // ИНН итоговой записи — из всех полей ИНН: присланное значение или то, что уже у главной
    const storedValue = db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck();
    const inns = [...fields.values()]
      .filter(field => isInnField(field.name))
      .map(field => (trimmed[field.id] != null ? trimmed[field.id] : storedValue.get(field.id, targetId) || ''));
    const clash = mergeDuplicate(db, kind, [targetId, ...sourceIds], { ...saved, inn: inns });
    if (clash) return sendDuplicate(req, res, kind, clash);

    const result = db.transaction(() => {
      const merge = duplicates.merge({
        kind,
        targetId,
        sourceIds,
        values: saved,
        custom: trimmed,
        userId: req.user.id,
        event: entityEvent,
      });
      // подпись тоста — на языке сотрудника (X-Lang)
      const label = translate(
        langOf(req),
        kind === 'contact' ? 'Контакты объединены: {0}' : 'Компании объединены: {0}',
        {
          0: merge.count,
        },
      );
      return { ...merge, undo: undo.custom('merge', { id: merge.id }, label, req.user.id) };
    })();
    res.json({ ok: true, id: result.id, target_id: targetId, undo: result.undo });
  });

  app.get('/api/merges', signedIn, (req, res) => {
    const kind = req.query.kind;
    if (!KINDS.includes(kind)) return fail(res, 400, 'Неизвестный тип записи');
    if (!can(req, 'contacts.edit')) return fail(res, 403, 'Нет прав на это действие');
    res.json(duplicates.history(kind, entityListSql(req, kind, 'e')));
  });

  // откат из истории — в течение 30 дней
  app.post('/api/merges/:id/undo', need('contacts.edit', 'see.contact_details'), (req, res) => {
    const merge = db
      .prepare("SELECT * FROM entity_merges WHERE id=? AND created_at >= datetime('now','-30 days')")
      .get(int(req.params.id));
    // объединение невидимой записи отвечает так же, как несуществующее, — раньше «уже отменено» и прочих ответов
    if (!merge || !seeEntity(req, merge.kind, merge.target_id, { withDeleted: true }))
      return fail(res, 404, 'Объединение не найдено или старше 30 дней');
    if (merge.undone_at) return fail(res, 410, 'Объединение уже отменено');
    if (!can(req, 'contacts.edit') || !can(req, 'contacts.delete')) return fail(res, 403, 'Нет прав на это действие');
    if (!entityAllowed(req, merge.kind, merge.target_id)) return fail(res, 404, 'Главная запись не найдена');
    const result = db.transaction(() => duplicates.undoMerge(merge.id, req.user.id, entityEvent))();
    res.json({ ok: true, restored: result.restored, source_ids: result.sourceIds });
  });
}
