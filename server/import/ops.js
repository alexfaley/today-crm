// Операции записи загрузчиков (порт класса Crm из tools/import/crm_db.py): поля, теги, контакт «дописать пустое»,
// смена этапа, ленты. Работает внутри открытой транзакции потока (server/import/run.js), решений о правах не принимает:
// права и видимость проверяют движки по допуску (importGrant). Источник правок via ставится в ленты и в историю
// через допуск: автор — владелец ключа.
import {
  SheetError,
  cleanEmail,
  clean,
  isEmpty,
  lower,
  mergeTagsStrict,
  normalize,
  placePhone,
  formatPhone,
} from './sheet.js';
import { customValueError } from '../field-values.js';
import { splitName } from '../person-name.js';
import { findDuplicate, isInnField } from '../duplicate-guard.js';
import { mapSet } from '../migration/jobs.js';

const PHONE_LABEL = {
  phone: 'телефон',
  work_phone: 'рабочий телефон',
  email: 'почта',
  email2: 'почта 2',
  email3: 'почта 3',
  position: 'должность',
};

// virtual: расчёт плана (правка 1). План не пишет в базу и не берёт блокировку записи: подключение у него только на
// чтение, а всё, что применение записало бы, остаётся в памяти поверх базы. Новые записи получают временные
// отрицательные номера, изменения существующих лежат в слое (contacts, deals, fields). Движки зовут одни и те же методы
// в обоих режимах, поэтому числа плана и применения совпадают по построению.
// «Имя Фамилия» → имя и фамилия отдельно, как при браузерной загрузке CSV (core.js nameParts)
const nameParts = full => {
  const text = String(full ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  const { first, last } = splitName(text);
  return { name: text, first_name: first, last_name: last };
};

export function createOps(db, grant, { virtual = false } = {}) {
  const q = sql => db.prepare(sql);
  const st = {
    fields: q('SELECT id,entity_type,name,field_type,options_json FROM custom_fields ORDER BY id'),
    fieldValue: q('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?'),
    setField: q(
      'INSERT INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?) ON CONFLICT(field_id,entity_id) DO UPDATE SET value=excluded.value',
    ),
    contact: q('SELECT name,company_id,phone,work_phone,email,email2,email3,position FROM contacts WHERE id=?'),
    activity: q('INSERT INTO activity (deal_id,user_id,event,via) VALUES (?,?,?,?)'),
    entityActivity: q('INSERT INTO entity_activity (entity_type,entity_id,user_id,event,via) VALUES (?,?,?,?,?)'),
    stageName: q('SELECT name FROM stages WHERE id=?'),
    moveDeal: q('UPDATE deals SET stage_id=?,loss_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?'),
    dealTags: q('SELECT tags FROM deals WHERE id=?'),
    setTags: q('UPDATE deals SET tags=?,updated_at=CURRENT_TIMESTAMP WHERE id=?'),
  };
  const allFields = st.fields.all();
  let tempId = 0;
  const nextTemp = () => --tempId;
  const layer = { contacts: new Map(), deals: new Map(), values: new Map(), stageOrder: new Map() };
  const valueKey = (fieldId, entityId) => `${fieldId}:${entityId}`;
  const mine = (map, id, load) => {
    if (!map.has(id)) map.set(id, load());
    return map.get(id);
  };
  const prep = {
    dealRow: q('SELECT name,stage_id,contact_id,company_id,owner_id,tags FROM deals WHERE id=?'),
    stageName: q('SELECT name FROM stages WHERE id=?'),
  };
  const insert = {
    company: q('INSERT INTO companies (name,owner_id,phone,email) VALUES (?,?,?,?)'),
    contact: q('INSERT INTO contacts (name,first_name,last_name,company_id,owner_id) VALUES (?,?,?,?,?)'),
    deal: q(
      'INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,tags,price,loss_reason) VALUES (?,?,?,?,?,?,?,?)',
    ),
    link: q('INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id) VALUES (?,?)'),
    note: q('INSERT INTO notes (deal_id,user_id,body) VALUES (?,?,?)'),
  };
  const actor = grant.userId,
    via = grant.via ?? null;

  // стадии виртуальной воронки и сделок: названия этапов по номеру (в том числе отрицательному)
  const virtualStages = new Map();
  const stageNameOf = id => virtualStages.get(id) ?? prep.stageName.get(id).name;

  const ops = {
    virtual,
    // своё поле по названию (без учёта регистра): { id, field_type, options_json }; нет — ошибка плана
    field(entity, name) {
      const wanted = lower(clean(name));
      // скрытые от роли поля для загрузки не существуют: их нет ни в ответе, ни в перечне «Есть»
      const shown = allFields.filter(f => !grant.hiddenFields?.includes(f.id));
      const found = shown.find(f => f.entity_type === entity && lower(f.name) === wanted);
      if (!found) {
        const names = shown.filter(f => f.entity_type === entity).map(f => f.name);
        const kind = { deal: 'сделки', contact: 'контакта', company: 'компании' }[entity];
        throw new SheetError(`Своего поля «${name}» у ${kind} нет. Есть: ${names.join(', ') || 'нет своих полей'}`);
      }
      return found;
    },
    // значение своего поля для записи: normalize + проверка по типу. → { value, error }; пустое — { value: '' }.
    // Не прошло — ошибка с названием поля, без молчаливой потери (правка 16)
    checkValue(field, raw, name = '') {
      const text = clean(raw);
      if (!text) return { value: '' };
      const value = normalize(text, field.field_type, name);
      if (!value) return { value: '', error: `Поле «${field.name}»: введите дату как ДД.ММ.ГГГГ или ГГГГ-ММ-ДД` };
      if (value.length > 1000) return { value, error: `Поле «${field.name}»: значение длиннее 1000 знаков` };
      const error = customValueError(field, value);
      return error ? { value, error: `Поле «${field.name}»: ${error}` } : { value };
    },
    fieldValue(fieldId, entityId) {
      const key = valueKey(fieldId, entityId);
      if (virtual && layer.values.has(key)) return clean(layer.values.get(key));
      if (entityId < 0) return '';
      return clean(st.fieldValue.get(fieldId, entityId)?.value);
    },
    setField(fieldId, entityId, value) {
      const text = String(value).slice(0, 2000);
      if (virtual || entityId < 0) layer.values.set(valueKey(fieldId, entityId), text);
      else st.setField.run(fieldId, entityId, text);
    },
    // варианты списка своего поля
    setOptions(field, options) {
      field.options_json = JSON.stringify(options);
      if (!virtual) db.prepare('UPDATE custom_fields SET options_json=? WHERE id=?').run(field.options_json, field.id);
    },

    // воронка с этапами [[название, цвет, вид]] → { id, stages: [{ id, name, kind }] }
    createPipeline(name, stages) {
      if (virtual) {
        const id = nextTemp();
        return {
          id,
          stages: stages
            .map(([n, , kind]) => ({ id: nextTemp(), name: n, kind }))
            .map(x => (virtualStages.set(x.id, x.name), x)),
        };
      }
      const pid = Number(
        db.prepare('INSERT INTO pipelines (name,sort_order) VALUES (?,(SELECT COUNT(*) FROM pipelines))').run(name)
          .lastInsertRowid,
      );
      const insertStage = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
      const made = stages.map(([n, color, kind], i) => ({
        id: Number(insertStage.run(pid, n, color, i, kind).lastInsertRowid),
        name: n,
        kind,
      }));
      return { id: pid, stages: made };
    },
    // новый рабочий этап сразу после этапа с порядком anchorOrder, как POST /api/stages с position
    addStageAfter(pipelineId, name, anchorOrder, color) {
      if (virtual) {
        const id = nextTemp();
        virtualStages.set(id, name);
        return id;
      }
      const order = anchorOrder + 1;
      db.prepare('UPDATE stages SET sort_order=sort_order+1 WHERE pipeline_id=? AND sort_order>=?').run(
        pipelineId,
        order,
      );
      return Number(
        db
          .prepare('INSERT INTO stages (pipeline_id,name,color,sort_order) VALUES (?,?,?,?)')
          .run(pipelineId, name, color, order).lastInsertRowid,
      );
    },

    insertCompany(name, owner, phone, email) {
      if (virtual) return nextTemp();
      return Number(insert.company.run(name, owner, phone, email).lastInsertRowid);
    },
    insertContact(name, companyId, owner) {
      if (virtual) {
        const id = nextTemp();
        layer.contacts.set(id, {
          phone: '',
          work_phone: '',
          email: '',
          email2: '',
          email3: '',
          position: '',
          company_id: companyId,
        });
        return id;
      }
      const person = nameParts(name);
      return Number(
        insert.contact.run(person.name, person.first_name, person.last_name, companyId, owner).lastInsertRowid,
      );
    },
    insertDeal(name, stageId, companyId, contactId, owner, tags, price, lossReason) {
      if (virtual) {
        const id = nextTemp();
        layer.deals.set(id, {
          name,
          stage_id: stageId,
          contact_id: contactId,
          company_id: companyId,
          owner_id: owner,
          tags,
        });
        return id;
      }
      return Number(
        insert.deal.run(name, stageId, companyId, contactId, owner, tags, price, lossReason).lastInsertRowid,
      );
    },
    linkContact(dealId, contactId) {
      if (!virtual) insert.link.run(dealId, contactId);
    },
    // внешний номер новой сделки (настройка external_id) — в карту переезда, как номер сделки ОМА у переезда
    // (server/migration/jobs.js): повторная загрузка и переезд из ОМА узнают сделку по нему. Живую сделку с этим номером
    // движок пропускает заранее; не вышло — вся транзакция откатывается, а не остаётся сделка без номера
    mapExternal(dealId, externalId) {
      if (!virtual && !mapSet(db, 'deal', externalId, dealId))
        throw new Error(`Сделка с внешним номером «${externalId}» уже есть в CRM`);
    },
    insertNote(dealId, body) {
      if (!virtual) insert.note.run(dealId, grant.userId, body);
    },

    // телефоны и почта контакта сейчас (с учётом слоя)
    contactRow(contactId) {
      return mine(layer.contacts, contactId, () => ({ ...st.contact.get(contactId) }));
    },
    // сделка сейчас: этап, контакт, компания, ответственный, теги (с учётом слоя)
    dealState(dealId) {
      return mine(layer.deals, dealId, () => ({ ...prep.dealRow.get(dealId) }));
    },
    setDealContact(dealId, contactId) {
      if (virtual) ops.dealState(dealId).contact_id = contactId;
      else db.prepare('UPDATE deals SET contact_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(contactId, dealId);
      if (!virtual) ops.dealState(dealId).contact_id = contactId;
    },

    // дописать только пустое. values: { phone|work_phone|email|email2|email3|position|"field:<имя>": значение }.
    // → { filled: [что дописано], kept: сколько полей уже было заполнено, taken: сколько телефонов и почт уже у других }
    fillContact(contactId, values, { skipValues = [] } = {}) {
      const filled = [];
      let kept = 0,
        taken = 0;
      const row = ops.contactRow(contactId);
      for (const [key0, raw] of Object.entries(values)) {
        let key = key0;
        let value = clean(raw);
        if (isEmpty(value, skipValues)) continue;
        if (key.startsWith('field:')) {
          const name = key.slice(6),
            field = ops.field('contact', name);
          const checked = ops.checkValue(field, value, name);
          if (checked.error) throw new SheetError(checked.error);
          value = checked.value;
          if (!value) continue;
          if (ops.fieldValue(field.id, contactId)) {
            kept++;
            continue;
          }
          if (isInnField(field.name) && findDuplicate(db, 'contact', { inn: value }, { exceptId: contactId })) {
            taken++;
            continue;
          }
          ops.setField(field.id, contactId, value);
          filled.push(name);
          continue;
        }
        if (key === 'phone' || key === 'work_phone') {
          if (key === 'phone') {
            const placed = placePhone(value);
            if (placed.work_phone) {
              key = 'work_phone';
              value = placed.work_phone;
            } else value = placed.phone;
          } else value = formatPhone(value);
        } else if (key === 'email' || key === 'email2' || key === 'email3') value = cleanEmail(value);
        else if (key !== 'position') throw new SheetError(`Неизвестное поле контакта «${key}»`);
        if (!value) continue;
        if (clean(row[key])) {
          kept++;
          continue;
        }
        // телефон или почта уже у другого контакта: не дописываем (база такую запись не пустит)
        if (key !== 'position' && findDuplicate(db, 'contact', { ...row, [key]: value }, { exceptId: contactId })) {
          taken++;
          continue;
        }
        if (!virtual && contactId > 0)
          db.prepare(`UPDATE contacts SET ${key}=? WHERE id=?`).run(value.slice(0, 255), contactId);
        row[key] = value.slice(0, 255);
        filled.push(PHONE_LABEL[key]);
      }
      return { filled, kept, taken };
    },

    contactLog(contactId, text) {
      if (!virtual) st.entityActivity.run('contact', contactId, actor, text, via);
    },
    entityLog(type, id, text) {
      if (!virtual) st.entityActivity.run(type, id, actor, text, via);
    },
    dealLog(dealId, text) {
      if (!virtual) st.activity.run(dealId, actor, text, via);
    },

    // сделка на другой этап: история этапов (триггер) и строка в ленте, как при переносе в интерфейсе
    move(dealId, stageId, lossReason = '') {
      const deal = ops.dealState(dealId);
      deal.stage_id = stageId;
      if (virtual) return;
      st.moveDeal.run(stageId, lossReason, dealId);
      ops.dealLog(dealId, `Этап изменён: ${stageNameOf(stageId)}`);
    },
    // дописать теги; true, если что-то добавилось
    addTags(dealId, tags) {
      const deal = ops.dealState(dealId);
      const merged = mergeTagsStrict(deal.tags, tags);
      if (merged === mergeTagsStrict(deal.tags, [])) return false;
      deal.tags = merged;
      if (!virtual) st.setTags.run(merged, dealId);
      return true;
    },
  };
  return ops;
}
