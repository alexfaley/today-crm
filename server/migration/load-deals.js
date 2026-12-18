// Переезд из ОМА, перенос воронки, часть 2: воронка и этапы, сделки и связи, история этапов, примечания, звонки, файлы,
// задачи, доступ к воронке. Порт второй половины tools/import/amo_load.py построчно.
// Работает внутри транзакции вызывающего (поток записи); сотрудников, поля, компании и контакты
// заводит loadPeople (load-people.js), сюда приходят его карты «id в ОМА → id в CRM».
// Отличия от Python:
//   - этап в migration_map — под ключом «<воронка ОМА>:<этап ОМА>»: этапы «Успешно» и «Закрыто» (142, 143) есть в каждой
//     воронке под одним номером;
//   - примечание и задача, чей номер уже в migration_map, второй раз не создаются (общие примечания контакта при
//     переносе нескольких воронок);
//   - файл копируется в uploadDir под случайным именем, права 600; нет файла выгрузки — вложение пропускается;
//   - воронка с занятым именем без targetName — ошибка (Python тоже останавливается);
//   - воронка, уже перенесённая прежним заданием (карта этапов ведёт в живую воронку CRM), не создаётся заново: перенос
//     доливает в неё, не меняя имени и архива, недостающие этапы добавляет;
//   - новая воронка встаёт последней; стартовая пустая «Воронка — новые лиды» удаляется;
//   - сотрудникам с ролью «только назначенные воронки», на которых есть сделки воронки, воронка открывается.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { mapGet, mapSet } from './jobs.js';
import { fieldValue, tagsOf, ts } from './load-people.js';
import { Phones } from './phones.js';

const ENTITY = { leads: 'deal', contacts: 'contact', companies: 'company' };
const LOST_NAMES = ['закрыто и не реализовано'];
const START_PIPELINE = 'Воронка — новые лиды';
const MIME = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  csv: 'text/csv',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  json: 'application/json',
  html: 'text/html',
};

const cut = (text, n) =>
  Array.from(String(text ?? ''))
    .slice(0, n)
    .join('');
const mimeOf = name => MIME[String(name).split('.').pop().toLowerCase()] ?? 'application/octet-stream';
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const isoTime = unix => (unix ? new Date(Number(unix) * 1000).toISOString() : null);

// Всё, что перенос пропустил: первые SKIPPED_LIMIT записей и счётчик по видам (по всем пропущенным).
// Виды: file (вложение), note, task, field (значение своего поля), phone (номер из примечания).
export const SKIPPED_LIMIT = 200;
export function makeSkipped() {
  const list = [];
  const count = {};
  return {
    list,
    count,
    add(kind, srcId, reason) {
      count[kind] = (count[kind] ?? 0) + 1;
      if (list.length < SKIPPED_LIMIT) list.push({ kind, srcId: String(srcId), reason });
    },
  };
}

export const readExport = (dir, name, fallback) => {
  const file = path.join(dir, `${name}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
};

// ── воронка и этапы ──
// имя воронки для сравнения: без пробелов по краям и без учёта регистра (план, plan.js, сравнивает так же)
export const pipelineNameKey = name =>
  String(name ?? '')
    .trim()
    .toLowerCase();

// воронка CRM, в которую карта этапов уже ведёт эту воронку ОМА (прежний перенос), или null
export function mappedPipelineId(db, pipeline) {
  const stageRow = db.prepare('SELECT pipeline_id FROM stages WHERE id=?').pluck();
  for (const s of pipeline?._embedded?.statuses ?? []) {
    const stage = mapGet(db, 'stage', `${pipeline.id}:${s.id}`);
    if (stage === undefined) continue;
    const pid = stageRow.get(stage);
    if (pid !== undefined) return pid;
  }
  return null;
}

function stageKind(s) {
  if (['won', 'lost', 'active'].includes(s.kind)) return s.kind;
  return s.id === 142 ? 'won' : s.id === 143 || LOST_NAMES.includes(String(s.name).toLowerCase()) ? 'lost' : 'active';
}

// прежняя воронка: этапы по карте, недостающие — новыми этапами в конце
function reusePipeline(db, { jobId, pipeline, pipelineId, usable }) {
  const stages = new Map();
  const inPipeline = db.prepare('SELECT 1 FROM stages WHERE id=? AND pipeline_id=?');
  const insert = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
  let order = db.prepare('SELECT COALESCE(MAX(sort_order),0) FROM stages WHERE pipeline_id=?').pluck().get(pipelineId);
  for (const s of usable) {
    const key = `${pipeline.id}:${s.id}`;
    const mapped = mapGet(db, 'stage', key);
    if (mapped !== undefined && inPipeline.get(mapped, pipelineId)) {
      stages.set(String(s.id), mapped);
      continue;
    }
    const id = Number(insert.run(pipelineId, s.name, s.color || '#dce7fb', ++order, stageKind(s)).lastInsertRowid);
    stages.set(String(s.id), id);
    mapSet(db, 'stage', key, id, { jobId });
  }
  return { pipelineId, stages, firstStage: stages.size ? Math.min(...stages.values()) : null, reused: true };
}

export function createPipeline(db, { jobId, pipeline, target }) {
  const sortedStatuses = [...(pipeline._embedded?.statuses ?? [])].sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
  const existing = mappedPipelineId(db, pipeline);
  if (existing !== null)
    return reusePipeline(db, {
      jobId,
      pipeline,
      pipelineId: existing,
      usable: sortedStatuses.filter(s => s.type !== 1),
    });
  const name = String(target.targetName ?? pipeline.name ?? '').trim();
  if (!name) throw new Error('У воронки нет названия');
  // lower() в SQLite не знает кириллицы: имена сравниваются здесь (воронок десятки)
  const key = pipelineNameKey(name);
  if (
    db
      .prepare('SELECT name FROM pipelines')
      .pluck()
      .all()
      .some(n => pipelineNameKey(n) === key)
  )
    throw new Error(`Воронка «${name}» уже есть в CRM: укажите другое название`);
  // стартовая воронка свежей базы не нужна, если в ней нет сделок
  for (const old of db.prepare('SELECT id FROM pipelines WHERE name=?').pluck().all(START_PIPELINE)) {
    if (!db.prepare('SELECT 1 FROM deals d JOIN stages s ON s.id=d.stage_id WHERE s.pipeline_id=?').get(old))
      db.prepare('DELETE FROM pipelines WHERE id=?').run(old);
  }
  const usable = sortedStatuses.filter(s => s.type !== 1);
  if (!usable.length)
    throw new Error(`В воронке «${name}» нет этапов для переноса: в выгрузке только «Неразобранное» или этапов нет`);
  const order = db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 FROM pipelines').pluck().get();
  const pipelineId = Number(
    db
      .prepare('INSERT INTO pipelines (name,sort_order,archived_at) VALUES (?,?,?)')
      .run(name, order, target.archive ? sqlNow() : null).lastInsertRowid,
  );
  const stages = new Map(); // этап ОМА → этап CRM
  const insert = db.prepare('INSERT INTO stages (pipeline_id,name,color,sort_order,kind) VALUES (?,?,?,?,?)');
  for (const s of usable) {
    const id = Number(insert.run(pipelineId, s.name, s.color || '#dce7fb', s.sort ?? 0, stageKind(s)).lastInsertRowid);
    stages.set(String(s.id), id);
    mapSet(db, 'stage', `${pipeline.id}:${s.id}`, id, { jobId });
  }
  return { pipelineId, stages, firstStage: stages.size ? Math.min(...stages.values()) : null };
}

// ── сделки и связи ──
export function loadDeals(db, { jobId, leads, stages, firstStage, people, dealOwner, skipped }) {
  const { fields, contacts, companies } = people;
  const company = src => companies.get(String(src)) ?? null;
  const contact = src => contacts.get(String(src)) ?? null;
  const insertDeal = db.prepare(
    `INSERT INTO deals (name,stage_id,company_id,contact_id,owner_id,price,source,description,tags,created_at,updated_at)
     VALUES (@name,@stage,@company,@contact,@owner,@price,@source,@description,@tags,COALESCE(@created,CURRENT_TIMESTAMP),COALESCE(@updated,CURRENT_TIMESTAMP))`,
  );
  const link = db.prepare(
    'INSERT OR IGNORE INTO deal_contacts (deal_id,contact_id,created_at) VALUES (?,?,COALESCE(?,CURRENT_TIMESTAMP))',
  );
  const put = db.prepare('INSERT OR REPLACE INTO custom_field_values (field_id,entity_id,value) VALUES (?,?,?)');
  const log = db.prepare('INSERT INTO activity (deal_id,user_id,event,created_at) VALUES (?,?,?,CURRENT_TIMESTAMP)');
  const alive = db.prepare('SELECT contact_id FROM deals WHERE id=? AND deleted_at IS NULL');
  const reused = new Set(); // сделки ОМА, уже перенесённые раньше (по карте): их не трогаем
  const deals = new Map(); // сделка ОМА → сделка CRM
  const dealContact = new Map(); // сделка CRM → основной контакт
  for (const l of leads) {
    const prevId = mapGet(db, 'deal', l.id);
    const prev = prevId === undefined ? undefined : alive.get(prevId);
    if (prev) {
      deals.set(String(l.id), prevId);
      reused.add(String(l.id));
      if (prev.contact_id) dealContact.set(prevId, prev.contact_id);
      continue;
    }
    const emb = l._embedded ?? {};
    const cs = emb.contacts ?? [];
    const main = cs.find(c => c.is_main) ?? cs[0] ?? null;
    const comps = emb.companies ?? [];
    const did = Number(
      insertDeal.run({
        name: cut(l.name || `Сделка ${l.id}`, 255),
        stage: stages.get(String(l.status_id)) ?? firstStage,
        company: comps.length ? company(comps[0].id) : null,
        contact: main ? contact(main.id) : null,
        owner: dealOwner(l.responsible_user_id),
        price: Math.trunc(Number(l.price) || 0),
        source: l.remoteId ? cut(l.source, 255) : '',
        description: l.remoteId ? l.description || '' : '',
        tags: tagsOf(l),
        created: ts(l.created_at),
        updated: ts(l.updated_at),
      }).lastInsertRowid,
    );
    deals.set(String(l.id), did);
    if (!mapSet(db, 'deal', l.id, did, { jobId }))
      throw new Error(`Сделка ОМА #${l.id}: в карте переноса уже есть живая сделка CRM, новую не записать`);
    if (main && contact(main.id)) dealContact.set(did, contact(main.id));
    for (const c of cs) if (contact(c.id)) link.run(did, contact(c.id), ts(l.created_at));
    for (const f of l.custom_fields_values ?? []) {
      const field = fields.get(String(f.field_id));
      const value = field ? cut(fieldValue(f, field.type), 2000) : '';
      if (value) put.run(field.id, did, value);
      else if (!field && fieldValue(f, 'text'))
        skipped?.add('field', `${l.id}:${f.field_id}`, 'поля нет в выгрузке полей ОМА');
    }
    log.run(
      did,
      null,
      l.remoteId
        ? `Перенесено из Битрикс24, ${l.kind === 'lead' ? 'лид' : 'сделка'} #${l.remoteId}`
        : `Перенесено из ОМА, сделка #${l.id}`,
    );
  }
  return { deals, dealContact, reused };
}

// ── история этапов ──
const statusOf = v => (v?.[0] ?? {}).lead_status ?? {};

// события одной сделки по порядку: при равном времени «создана» первой, следующий перевод — с этапа, где закончился предыдущий
export function ordered(items) {
  let rest = [...items].sort(
    (a, b) => a.created_at - b.created_at || (a.type !== 'lead_added') - (b.type !== 'lead_added'),
  );
  const out = [];
  let last = null;
  while (rest.length) {
    const now = rest[0].created_at;
    const same = rest.filter(e => e.created_at === now);
    const pick =
      same.find(e => e.type === 'lead_added') ??
      same.find(e => last !== null && statusOf(e.value_before).id === last) ??
      same.find(e => !same.some(o => o !== e && statusOf(o.value_after).id === statusOf(e.value_before).id)) ??
      same[0];
    rest = rest.filter(e => e !== pick);
    out.push(pick);
    if (pick.type !== 'lead_added') last = statusOf(pick.value_after).id;
  }
  return out;
}

export function loadHistory(db, { leads, events, pipeline, stages, firstStage, deals, user, reused = new Set() }) {
  const byLead = new Map();
  for (const e of events) {
    if (reused.has(String(e.entity_id))) continue;
    if (!byLead.has(e.entity_id)) byLead.set(e.entity_id, []);
    byLead.get(e.entity_id).push(e);
  }
  const del = db.prepare('DELETE FROM deal_stage_history WHERE deal_id=?');
  const insert = db.prepare(
    `INSERT INTO deal_stage_history (deal_id,from_pipeline_id,from_stage_id,from_stage_name,to_pipeline_id,to_stage_id,to_stage_name,user_id,created_at)
     SELECT ?, fs.pipeline_id, fs.id, fs.name, ts.pipeline_id, ts.id, ts.name, ?, COALESCE(?,CURRENT_TIMESTAMP)
       FROM stages ts LEFT JOIN stages fs ON fs.id=? WHERE ts.id=?`,
  );
  let count = 0;
  for (const l of leads) {
    if (reused.has(String(l.id))) continue; // уже перенесена: её историю не пересобираем
    const did = deals.get(String(l.id));
    del.run(did);
    const rows = [];
    let prev = null;
    for (const e of ordered(byLead.get(l.id) ?? [])) {
      const after = statusOf(e.value_after);
      const before = statusOf(e.value_before);
      const to = after.pipeline_id === pipeline.id ? (stages.get(String(after.id)) ?? null) : null;
      if (to === null) continue;
      const from = before.pipeline_id === pipeline.id ? (stages.get(String(before.id)) ?? null) : null;
      if (e.type === 'lead_added' || (prev === null && from === null)) {
        if (prev === null) {
          rows.push([null, to, e.created_at, e.created_by]);
          prev = to;
        }
        continue;
      }
      if (prev === null) {
        // пришла из этапа этой воронки, а события «создана» нет
        rows.push([null, from, l.created_at, null]);
        prev = from;
      }
      if (to !== prev) {
        rows.push([prev, to, e.created_at, e.created_by]);
        prev = to;
      }
    }
    const current = stages.get(String(l.status_id)) ?? firstStage;
    if (!rows.length) {
      rows.push([null, current, l.created_at, null]);
      prev = current;
    }
    if (prev !== current) rows.push([prev, current, l.updated_at, null]);
    for (const [frm, to, at, by] of rows) {
      insert.run(did, user(by), ts(at), frm, to);
      count++;
    }
  }
  return count;
}

// ── примечания, звонки, вложения ──
export function loadNotes(db, { jobId, exportDir, uploadDir, notes, targets, user, dealContact, skipped }) {
  const counts = { notes: 0, calls: 0, files: 0 };
  const noteTexts = new Map(); // контакт → тексты примечаний (его и его сделок), где менеджеры писали телефоны
  const filesRoot = path.resolve(exportDir, 'files');
  // номера из примечаний нужны только контактам, у которых остался пустой «Мобильный» или «Рабочий»
  const wantsPhone = new Map();
  const phonesOf = db.prepare('SELECT phone,work_phone FROM contacts WHERE id=?');
  const needsPhone = cid => {
    if (!wantsPhone.has(cid)) {
      const row = phonesOf.get(cid);
      wantsPhone.set(cid, !!row && (!String(row.phone).trim() || !String(row.work_phone).trim()));
    }
    return wantsPhone.get(cid);
  };
  const converted = readExport(exportDir, 'files_converted', {});
  const insertNote = db.prepare(
    'INSERT INTO notes (deal_id,user_id,body,created_at) VALUES (?,?,?,COALESCE(?,CURRENT_TIMESTAMP))',
  );
  const insertEntityNote = db.prepare(
    'INSERT INTO entity_notes (entity_type,entity_id,user_id,body,created_at) VALUES (?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP))',
  );
  // звонки из ОМА — прошлая переписка, уже прочитана: seen_at = created_at
  const insertCall = db.prepare(
    'INSERT INTO deal_communications (deal_id,user_id,kind,direction,body,created_at,seen_at) VALUES (?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),COALESCE(?,CURRENT_TIMESTAMP))',
  );
  const insertFile = db.prepare(
    `INSERT INTO attachments (entity_type,entity_id,user_id,filename,mime_type,byte_size,stored_name,created_at)
     VALUES (?,?,?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP))`,
  );
  for (const ent of ['leads', 'contacts', 'companies']) {
    for (const n of notes?.[ent] ?? []) {
      if (!/^\d+$/.test(String(n.id))) {
        skipped?.add(n.note_type === 'attachment' ? 'file' : 'note', n.id, 'bad id');
        continue;
      }
      if (mapGet(db, 'note', n.id) !== undefined) continue;
      const target = targets[ent].get(String(n.entity_id));
      if (!target) {
        skipped?.add(
          n.note_type === 'attachment' ? 'file' : 'note',
          n.id,
          'запись, к которой относится примечание, не перенесена',
        );
        continue;
      }
      const p = n.params ?? {};
      const type = n.note_type;
      const at = ts(n.created_at);
      const by = user(n.created_by);
      let crmId;
      if (type === 'attachment') {
        const src = path.resolve(filesRoot, String(n.id));
        if (path.dirname(src) !== filesRoot) {
          skipped?.add('file', n.id, 'путь вне папки выгрузки');
          continue;
        }
        if (!uploadDir) {
          skipped?.add('file', n.id, 'папка вложений не настроена');
          continue;
        }
        let st = null;
        try {
          st = fs.lstatSync(src);
        } catch {
          // нет файла: ниже в отчёт
        }
        if (!st) {
          skipped?.add('file', n.id, 'файла нет в выгрузке');
          continue;
        }
        if (!st.isFile()) {
          skipped?.add('file', n.id, 'не обычный файл');
          continue;
        }
        fs.mkdirSync(uploadDir, { recursive: true });
        const stored = randomBytes(24).toString('hex');
        const dest = path.join(uploadDir, stored);
        fs.copyFileSync(src, dest);
        fs.chmodSync(dest, 0o600);
        const name = cut(converted[String(n.id)] || p.original_name || p.file_name || `file-${n.id}`, 255);
        crmId = Number(
          insertFile.run(ENTITY[ent], target, by, name, mimeOf(name), st.size, stored, at).lastInsertRowid,
        );
        counts.files++;
      } else if (['call_in', 'call_out', 'email_in', 'email_out'].includes(type) && ent === 'leads') {
        const body = p.text || `Звонок, ${p.duration || 0} с`;
        crmId = Number(
          insertCall.run(
            target,
            by,
            type.startsWith('email') ? 'email' : 'call',
            type.endsWith('_in') ? 'incoming' : 'outgoing',
            cut(body, 10000),
            at,
            at,
          ).lastInsertRowid,
        );
        if (type.startsWith('email')) counts.notes++;
        else counts.calls++;
      } else {
        const text = p.text || p.service || JSON.stringify(p);
        // текст из одних пробелов: примечание не переносится, сверка вычитает его из «Примечаний и звонков»
        if (!String(text).trim()) {
          skipped?.add('note', n.id, 'пустое примечание');
          continue;
        }
        const holder = ent === 'contacts' ? target : ent === 'leads' ? dealContact?.get(target) : null;
        if (holder && String(p.text ?? '').trim() && needsPhone(holder)) {
          if (!noteTexts.has(holder)) noteTexts.set(holder, []);
          noteTexts.get(holder).push(p.text);
        }
        crmId =
          ent === 'leads'
            ? Number(insertNote.run(target, by, cut(text, 10000), at).lastInsertRowid)
            : Number(insertEntityNote.run(ENTITY[ent], target, by, cut(text, 10000), at).lastInsertRowid);
        counts.notes++;
      }
      mapSet(db, 'note', n.id, crmId, { jobId });
    }
  }
  return { counts, noteTexts };
}

// номера из примечаний — только в пустые «Мобильный» и «Рабочий»; номер, который база держит за другим контактом
// (триггер защиты от дублей), пропускается, а не обрывает перенос
export function phonesFromNotes(db, noteTexts, skipped) {
  let filled = 0;
  const select = db.prepare('SELECT phone,work_phone FROM contacts WHERE id=?');
  const upd = {
    phone: db.prepare('UPDATE contacts SET phone=? WHERE id=?'),
    work_phone: db.prepare('UPDATE contacts SET work_phone=? WHERE id=?'),
  };
  for (const [cid, texts] of noteTexts) {
    const row = select.get(cid);
    if (!row) continue;
    const ph = new Phones(row.phone, row.work_phone);
    for (const text of texts) ph.addText(text);
    for (const [col, value] of [
      ['phone', ph.phone],
      ['work_phone', ph.work],
    ]) {
      if (value === row[col]) continue;
      try {
        upd[col].run(cut(value, 80), cid);
        filled++;
      } catch (e) {
        // триггер защиты от дублей (RAISE(ABORT, 'DUPLICATE …')): номер у другого контакта; остальные ошибки — наружу
        if (!/DUPLICATE/.test(String(e?.message))) throw e;
        skipped?.add('phone', cid, `номер ${value} из примечания уже есть у другого контакта`);
      }
    }
  }
  return filled;
}

// ── задачи ──
export function loadTasks(db, { jobId, tasks, taskTypes, targets, user, dealOwner, skipped }) {
  const names = new Map((taskTypes ?? []).map(t => [t.id, t.name || 'Связаться']));
  let count = 0;
  const insert = {};
  for (const [ent, col] of [
    ['leads', 'deal_id'],
    ['contacts', 'contact_id'],
    ['companies', 'company_id'],
  ])
    insert[ent] = db.prepare(
      `INSERT INTO tasks (title,task_type,due_at,completed_at,completion_result,${col},owner_id,created_at,duration_minutes,all_day,created_by)
       VALUES (?,?,?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),?,?,?)`,
    );
  for (const t of tasks) {
    if (mapGet(db, 'task', t.id) !== undefined) continue;
    const stmt = insert[t.entity_type];
    const target = stmt ? targets[t.entity_type].get(String(t.entity_id)) : null;
    if (!stmt || !target) {
      skipped?.add(
        'task',
        t.id,
        stmt ? 'запись, к которой относится задача, не перенесена' : `неизвестный вид записи ${t.entity_type}`,
      );
      continue;
    }
    const till = t.complete_till;
    const allDay = till && (Number(till) + 3 * 3600) % 86400 === 86399 ? 1 : 0;
    const result = t.result && typeof t.result === 'object' ? t.result.text : '';
    const id = Number(
      stmt.run(
        cut(t.text || 'Задача', 500),
        names.get(t.task_type_id) ?? 'Связаться',
        isoTime(till),
        t.is_completed ? ts(t.updated_at) : null,
        cut(result || '', 2000),
        target,
        dealOwner(t.responsible_user_id),
        ts(t.created_at),
        allDay ? 0 : Math.floor((t.duration || 0) / 60),
        allDay,
        user(t.created_by),
      ).lastInsertRowid,
    );
    mapSet(db, 'task', t.id, id, { jobId });
    count++;
  }
  return count;
}

// ── доступ к воронке: ответственным, у кого роль «только назначенные воронки» ──
// только включённым сотрудникам: гостю и отключённому переезд воронку не открывает
export function openPipeline(db, { pipelineId, ownerId, source = 'ОМА' }) {
  const name = db.prepare('SELECT name FROM pipelines WHERE id=?').pluck().get(pipelineId);
  const candidates = db
    .prepare(
      `SELECT DISTINCT u.id,u.name FROM deals d JOIN stages s ON s.id=d.stage_id JOIN users u ON u.id=d.owner_id
         JOIN roles r ON r.id=u.role_id WHERE s.pipeline_id=? AND r.pipeline_scope='assigned' AND r.kind<>'guest'
         AND u.disabled_at IS NULL AND (u.access_until IS NULL OR u.access_until>?) ORDER BY u.id`,
    )
    .all(pipelineId, Math.floor(Date.now() / 1000));
  const insert = db.prepare('INSERT OR IGNORE INTO user_pipelines (user_id,pipeline_id) VALUES (?,?)');
  const journal = db.prepare(
    'INSERT INTO access_activity (target_type,target_id,target_name,user_id,event,via) VALUES (?,?,?,?,?,NULL)',
  );
  const opened = [];
  for (const u of candidates) {
    if (!insert.run(u.id, pipelineId).changes) continue;
    opened.push({ userId: u.id, pipelineId });
    journal.run('user', u.id, u.name, ownerId ?? null, `${u.name}: воронки: + ${name} (перенос из ${source})`);
  }
  return opened;
}
