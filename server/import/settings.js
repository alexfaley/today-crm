// Настройки загрузки таблицы: ключи и формы те же, что в docstring tools/import/sheet_new_deals.py
// и sheet_update_deals.py. Валидатор чистый, без базы: неизвестный ключ — ошибка (опечатка не должна молча менять
// смысл), actor — предупреждение (правки идут от сотрудника-владельца ключа).
// Исключение — external_id у new_deals: колонка с номером сделки во внешней системе (например «ID» выгрузки
// ОМА), повтор узнаётся по нему, а не по названию. Ключ есть только у серверной загрузки: Python-скрипт его не знает
// и останавливается, если ключ задан.
// parseSettings(kind, raw) → { settings, errors, warnings }; settings нормализованы (stage — всегда объект, списки —
// списки), при ошибках settings = null.

import { clean, lower } from './sheet.js';

const MAX_COLUMN = 200,
  MAX_LIST = 100,
  MAX_TAGS = 50,
  MAX_TEXT = 255;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

const NEW_KEYS = new Set([
  'pipeline',
  'stages_from',
  'stages',
  'actor',
  'owner',
  'deal_name',
  'stage',
  'tags',
  'price',
  'company',
  'contact',
  'deal_fields',
  'note',
  'skip_values',
  'lost_reason',
  'external_id',
]);
const UPDATE_KEYS = new Set([
  'actor',
  'find',
  'check_name',
  'stage',
  'create_stage_after',
  'add_tags',
  'contact',
  'skip_closed',
  'skip_values',
  'lost_reason',
]);
const COMPANY_KEYS = new Set(['name', 'inn', 'inn_field', 'phone', 'email']);
const CONTACT_PLAIN = new Set(['name', 'position', 'phone', 'email', 'match_field']);
const FILL_PLAIN = new Set(['phone', 'work_phone', 'email', 'email2', 'email3', 'position']);
const FIND_PLAIN = ['deal_id', 'deal_name', 'contact_phone', 'contact_email'];

export const FIND_KEYS = FIND_PLAIN;

export function parseSettings(kind, raw) {
  const errors = [],
    warnings = [];
  const err = (key, text) => errors.push(`Настройки, «${key}»: ${text}`);
  if (kind !== 'new_deals' && kind !== 'update_deals') {
    return { settings: null, errors: ['kind: new_deals или update_deals'], warnings };
  }
  if (!isObj(raw)) return { settings: null, errors: ['Настройки: нужен объект'], warnings };
  const allowed = kind === 'new_deals' ? NEW_KEYS : UPDATE_KEYS;
  for (const key of Object.keys(raw))
    if (!allowed.has(key)) err(key, 'неизвестный ключ. Допустимые: ' + [...allowed].join(', '));
  const out = {};

  const text = (key, { required = false, max = MAX_TEXT } = {}) => {
    const v = raw[key];
    if (v === undefined || v === null || v === '') {
      if (required) err(key, 'обязательный ключ');
      return undefined;
    }
    if (typeof v !== 'string') return void err(key, 'нужна строка');
    if (v.length > max) return void err(key, `длиннее ${max} знаков`);
    return v;
  };
  const column = (key, value, where = key) => {
    if (typeof value !== 'string' || !value.trim()) return void err(where, 'нужно название колонки таблицы');
    if (value.length > MAX_COLUMN) return void err(where, `название колонки длиннее ${MAX_COLUMN} знаков`);
    return value;
  };
  const strList = (key, value, max, where = key) => {
    if (!Array.isArray(value)) return void err(where, 'нужен список строк');
    if (value.length > max) return void err(where, `в списке больше ${max} значений`);
    if (value.some(v => typeof v !== 'string' || v.length > MAX_TEXT))
      return void err(where, `значения — строки до ${MAX_TEXT} знаков`);
    return value;
  };
  // названия (этапы, теги): пробелы и невидимые символы убираются, пустое название — ошибка; повтор без учёта регистра — тоже
  const names = (key, list, { dupes = true } = {}) => {
    if (!list) return list;
    const out = list.map(clean);
    if (out.some(v => !v)) err(key, 'пустое название');
    const seen = new Set();
    if (dupes)
      for (const v of out) {
        if (seen.has(lower(v))) err(key, `название «${v}» повторяется`);
        seen.add(lower(v));
      }
    return out;
  };

  if (raw.actor !== undefined)
    warnings.push('Настройка «actor» не нужна и игнорируется: правки идут от сотрудника, чьим ключом работает агент');

  if (kind === 'new_deals') {
    out.pipeline = text('pipeline', { required: true });
    out.deal_name = text('deal_name', { required: true });
    out.stages_from = text('stages_from');
    if (raw.stages !== undefined) out.stages = names('stages', strList('stages', raw.stages, MAX_LIST));
    out.owner = text('owner');
    out.lost_reason = text('lost_reason', { max: 120 });
    // stage строкой равна {default}
    if (raw.stage !== undefined && raw.stage !== null) {
      if (typeof raw.stage === 'string') out.stage = { default: raw.stage };
      else if (!isObj(raw.stage)) err('stage', 'строка или объект {column, map, default}');
      else {
        const s = {};
        for (const k of Object.keys(raw.stage))
          if (!['column', 'map', 'default'].includes(k)) err('stage', `неизвестный ключ «${k}»`);
        if (raw.stage.column !== undefined) s.column = column('stage', raw.stage.column, 'stage.column');
        if (raw.stage.default !== undefined) {
          if (typeof raw.stage.default !== 'string') err('stage', 'default — строка');
          else s.default = raw.stage.default;
        }
        if (raw.stage.map !== undefined) {
          if (!isObj(raw.stage.map)) err('stage', 'map — объект «значение: этап»');
          else if (Object.keys(raw.stage.map).length > MAX_LIST) err('stage', `в map больше ${MAX_LIST} значений`);
          else if (Object.values(raw.stage.map).some(v => typeof v !== 'string')) err('stage', 'в map этапы — строки');
          else s.map = raw.stage.map;
        }
        out.stage = s;
      }
    }
    if (raw.tags !== undefined)
      out.tags = names('tags', strList('tags', raw.tags, MAX_TAGS), { dupes: false })?.filter(Boolean);
    if (raw.price !== undefined && raw.price !== null) out.price = column('price', raw.price);
    if (raw.external_id !== undefined && raw.external_id !== null)
      out.external_id = column('external_id', raw.external_id);
    if (raw.note !== undefined) {
      const list = strList('note', raw.note, MAX_LIST);
      out.note = list?.map(c => column('note', c));
    }
    if (raw.company !== undefined) {
      if (!isObj(raw.company)) err('company', 'нужен объект');
      else {
        const c = {};
        for (const [k, v] of Object.entries(raw.company)) {
          if (!COMPANY_KEYS.has(k))
            err('company', `неизвестный ключ «${k}». Допустимые: ${[...COMPANY_KEYS].join(', ')}`);
          else
            c[k] =
              k === 'inn_field'
                ? typeof v === 'string' && v
                  ? v
                  : void err('company', 'inn_field — название своего поля компании')
                : column('company', v, `company.${k}`);
        }
        out.company = c;
      }
    }
    if (raw.contact !== undefined) {
      if (!isObj(raw.contact)) err('contact', 'нужен объект');
      else {
        const c = {};
        for (const [k, v] of Object.entries(raw.contact)) {
          if (k === 'match_field')
            c[k] = typeof v === 'string' && v ? v : void err('contact', 'match_field — название своего поля контакта');
          else if (CONTACT_PLAIN.has(k) || /^field:.+/.test(k)) c[k] = column('contact', v, `contact.${k}`);
          else
            err(
              'contact',
              `неизвестный ключ «${k}». Допустимые: name, position, phone, email, field:<своё поле>, match_field`,
            );
        }
        out.contact = c;
      }
    }
    if (raw.deal_fields !== undefined) {
      if (!isObj(raw.deal_fields)) err('deal_fields', 'нужен объект «своё поле сделки: колонка»');
      else {
        out.deal_fields = {};
        for (const [k, v] of Object.entries(raw.deal_fields))
          out.deal_fields[k] = column('deal_fields', v, `deal_fields.${k}`);
      }
    }
    if (raw.skip_values !== undefined) out.skip_values = strList('skip_values', raw.skip_values, MAX_LIST);
  } else {
    // обновление
    if (!isObj(raw.find)) err('find', 'обязательный ключ: объект с одним способом поиска и pipelines');
    else {
      const find = {};
      const ways = Object.keys(raw.find).filter(k => FIND_PLAIN.includes(k) || /^contact_field:.+/.test(k));
      for (const k of Object.keys(raw.find))
        if (k !== 'pipelines' && !ways.includes(k)) err('find', `неизвестный ключ «${k}»`);
      if (ways.length !== 1)
        err('find', `нужен ровно один способ поиска: ${FIND_PLAIN.join(', ')} или contact_field:<поле>`);
      else {
        const v = raw.find[ways[0]];
        if (ways[0] === 'deal_id' && Array.isArray(v)) {
          if (!v.length || v.length > 10) err('find', 'deal_id: от 1 до 10 колонок');
          else find[ways[0]] = v.map(c => column('find', c, 'find.deal_id'));
        } else find[ways[0]] = column('find', v, `find.${ways[0]}`);
      }
      if (!Array.isArray(raw.find.pipelines) || !raw.find.pipelines.length)
        err('find', 'pipelines: перечислите воронки, где искать сделки');
      else find.pipelines = strList('find', raw.find.pipelines, MAX_LIST, 'find.pipelines');
      out.find = find;
    }
    if (raw.check_name !== undefined && raw.check_name !== null) out.check_name = column('check_name', raw.check_name);
    out.stage = text('stage');
    out.create_stage_after = text('create_stage_after');
    if (out.create_stage_after && !out.stage) err('create_stage_after', 'нужен stage');
    if (raw.add_tags !== undefined)
      out.add_tags = names('add_tags', strList('add_tags', raw.add_tags, MAX_TAGS), { dupes: false })?.filter(Boolean);
    out.lost_reason = text('lost_reason', { max: 120 });
    if (raw.skip_closed !== undefined) {
      if (typeof raw.skip_closed !== 'boolean') err('skip_closed', 'true или false');
      else out.skip_closed = raw.skip_closed;
    }
    if (raw.skip_values !== undefined) out.skip_values = strList('skip_values', raw.skip_values, MAX_LIST);
    if (raw.contact !== undefined) {
      if (!isObj(raw.contact)) err('contact', 'нужен объект {fill, create_name}');
      else {
        const c = {};
        for (const k of Object.keys(raw.contact))
          if (!['fill', 'create_name'].includes(k)) err('contact', `неизвестный ключ «${k}»`);
        if (raw.contact.create_name !== undefined)
          c.create_name = column('contact', raw.contact.create_name, 'contact.create_name');
        if (raw.contact.fill !== undefined) {
          if (!isObj(raw.contact.fill)) err('contact', 'fill — объект «поле контакта: колонка»');
          else {
            c.fill = {};
            for (const [k, v] of Object.entries(raw.contact.fill)) {
              if (FILL_PLAIN.has(k) || /^field:.+/.test(k)) c.fill[k] = column('contact', v, `contact.fill.${k}`);
              else
                err(
                  'contact',
                  `fill: неизвестное поле «${k}». Допустимые: phone, work_phone, email, email2, email3, position, field:<своё поле>`,
                );
            }
          }
        }
        out.contact = c;
      }
    }
    if (!out.stage && !out.add_tags?.length && !out.contact?.fill && !out.contact?.create_name)
      err('stage', 'нечего делать: задайте stage, add_tags или contact');
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return errors.length ? { settings: null, errors, warnings } : { settings: out, errors, warnings };
}
