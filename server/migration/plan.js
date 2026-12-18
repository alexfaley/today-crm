// Переезд из ОМА, план перед переносом. Только чтение: база не пишется.
//   computePlan(db, { pipelines: [{ id, dir }], looseDir?, settings, uploadDir?, dataDir?, statfs? })
//   (прежняя форма exportDirs: { <id воронки ОМА>: папка } ещё принимается, но ключи-числа JS перебирает по возрастанию,
//   поэтому порядок задаёт только массив pipelines — тот же, в каком их переносит исполнитель)
// → { counts: { deals, contacts, companies, notes, tasks, files, fileBytes },
//     merges: [{ kind, srcIds, crmId|null, names, reason }], nameConflicts: [{ id, name, suggest, explicit? }],
//     unmappedUsers: [{ srcId, name }], diskFree, diskNeeded }
// Склейки считаются тем же KeyIndex и в том же порядке, что у переноса (loadPeople): по воронкам в порядке pipelines,
// затем looseDir; в каждой сначала компании, потом контакты; запись, уже лежащая в migration_map и живая, берётся по карте.
// Записи, которые перенос создал бы, в плане получают временные номера (SYNTH_BASE и выше) и попадают в KeyIndex, поэтому
// вторая воронка видит «созданное» первой. crmId = null: запись ОМА склеилась с другой записью ОМА, а не с карточкой CRM.
// counts.contacts и counts.companies — записи ОМА без повторов между воронками.
// Имена воронок: по порядку переноса каждая воронка занимает своё имя (targetName из настроек, иначе имя в ОМА; при
// совпадении — подсказку), следующие сравниваются и с ним. Совпало имя из ОМА — подсказка «<имя> (ОМА)», её возьмёт
// перенос. Совпало заданное targetName — конфликт с explicit: true: перенос не начнётся, пока имя не сменят.
import fs from 'node:fs';
import path from 'node:path';
import { personKey } from '../duplicates.js';
import { mapGet } from './jobs.js';
import { mappedPipelineId, pipelineNameKey, readExport } from './load-deals.js';
import { amoCompanyKeys, amoContactKeys, loadKeyIndex } from './match.js';

const SYNTH_BASE = 1e12;
const MARGIN = 50 * 1024 * 1024;
const TABLE = { contact: 'contacts', company: 'companies' };
// имя воронки для сравнения — то же, что у createPipeline
const norm = pipelineNameKey;
const byNumber = (a, b) => Number(a) - Number(b) || (a < b ? -1 : a > b ? 1 : 0);

// ближайший существующий каталог вверх по пути: место считаем там, куда перенос будет писать
function existingDir(dir) {
  let cur = path.resolve(dir);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
  return cur;
}

function freeSpace(statfs, dir) {
  const st = statfs(existingDir(dir));
  return Number(st.bavail) * Number(st.bsize);
}

function suggestName(name, taken, source = 'ОМА') {
  let n = 1;
  for (;;) {
    const suggest = `${name} (${source}${n === 1 ? '' : ' ' + n})`;
    if (!taken.has(norm(suggest))) return suggest;
    n++;
  }
}

// склейки по записям ОМА: копия решения place() из load-people.js без записи в базу
function simulate(db, dirs, index) {
  const alive = Object.fromEntries(
    Object.entries(TABLE).map(([kind, table]) => [
      kind,
      db.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`),
    ]),
  );
  const aliveRow = (kind, id) => (id === undefined || id === null ? null : (alive[kind].get(id) ?? null));
  const srcMap = new Map(); // `${kind}:${src}` → номер записи CRM (настоящий или временный)
  const synth = new Map(); // временный номер → { name, companyId, srcIds }
  const touched = new Map(); // `${kind}:${crmId}` → { kind, crmId, srcIds, names, reason }
  const names = new Map(); // `${kind}:${src}` → имя в ОМА
  let next = SYNTH_BASE;

  const infoOf = (kind, id) => (id >= SYNTH_BASE ? synth.get(id) : aliveRow(kind, id));
  const mappedTo = (kind, src) => {
    const key = `${kind}:${src}`;
    if (srcMap.has(key)) return srcMap.get(key);
    const row = aliveRow(kind, mapGet(db, kind, src));
    return row ? row.id : null;
  };

  function place(kind, item, keysInfo, extraCompany) {
    const src = String(item.id);
    const key = `${kind}:${src}`;
    names.set(key, String(item.name ?? ''));
    const mapped = mappedTo(kind, src);
    if (mapped !== null) {
      const row = infoOf(kind, mapped);
      srcMap.set(key, mapped);
      index.add(kind, mapped, {
        ...keysInfo,
        companyId: row?.company_id ?? row?.companyId ?? null,
        person: personKey(row?.name),
      });
      return mapped;
    }
    const hit = index.find(kind, keysInfo);
    const target = hit && infoOf(kind, hit.id);
    if (target) {
      const companyId = target.company_id ?? target.companyId ?? extraCompany ?? null;
      if (hit.id >= SYNTH_BASE) target.companyId = companyId;
      const tkey = `${kind}:${hit.id}`;
      if (!touched.has(tkey))
        touched.set(tkey, { kind, crmId: hit.id >= SYNTH_BASE ? null : hit.id, srcIds: new Set(), reason: hit.reason });
      const t = touched.get(tkey);
      t.srcIds.add(src);
      if (hit.id >= SYNTH_BASE) for (const s of target.srcIds) t.srcIds.add(s);
      srcMap.set(key, hit.id);
      if (hit.id >= SYNTH_BASE) target.srcIds.add(src);
      index.add(kind, hit.id, { ...keysInfo, companyId, person: personKey(target.name) });
      return hit.id;
    }
    const id = ++next;
    synth.set(id, { name: String(item.name ?? ''), companyId: keysInfo.companyId ?? null, srcIds: new Set([src]) });
    srcMap.set(key, id);
    index.add(kind, id, keysInfo);
    return id;
  }

  for (const dir of dirs) {
    const customFields = readExport(dir, 'custom_fields', {});
    const fieldNames = ent => new Map((customFields[ent] ?? []).map(f => [f.id, f.name]));
    const companyNames = fieldNames('companies');
    const contactNames = fieldNames('contacts');
    for (const c of readExport(dir, 'companies', [])) place('company', c, amoCompanyKeys(c, companyNames), null);
    for (const c of readExport(dir, 'contacts', [])) {
      const comps = c._embedded?.companies ?? [];
      const companyId = comps.length ? mappedTo('company', comps[0].id) : null;
      place('contact', c, { ...amoContactKeys(c, contactNames), companyId }, companyId);
    }
  }
  return [...touched.values()].map(t => {
    const srcIds = [...t.srcIds].sort(byNumber);
    return {
      kind: t.kind,
      srcIds,
      crmId: t.crmId,
      names: srcIds.map(s => names.get(`${t.kind}:${s}`) ?? ''),
      reason: t.reason,
    };
  });
}

// размер вложения: файл files/<id примечания>, есть только скачанные
function attachmentBytes(dir, note) {
  try {
    const st = fs.lstatSync(path.join(dir, 'files', String(note.id)));
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

function tally(dirs) {
  const seen = {
    contacts: new Set(),
    companies: new Set(),
    notes: new Set(),
    tasks: new Set(),
    files: new Set(),
    deals: new Set(),
  };
  let fileBytes = 0;
  const owners = new Set();
  const userNames = new Map();
  for (const { id, dir } of dirs) {
    for (const u of readExport(dir, 'users', [])) userNames.set(String(u.id), String(u.name ?? ''));
    for (const l of readExport(dir, 'leads', [])) {
      seen.deals.add(`${id}:${l.id}`);
      owners.add(l.responsible_user_id);
    }
    for (const c of readExport(dir, 'contacts', [])) seen.contacts.add(String(c.id));
    for (const c of readExport(dir, 'companies', [])) seen.companies.add(String(c.id));
    for (const t of readExport(dir, 'tasks', [])) {
      seen.tasks.add(String(t.id));
      owners.add(t.responsible_user_id);
    }
    for (const list of Object.values(readExport(dir, 'notes', {}))) {
      for (const n of list ?? []) {
        owners.add(n.created_by);
        if (n.note_type !== 'attachment') {
          seen.notes.add(String(n.id));
          continue;
        }
        if (seen.files.has(String(n.id))) continue;
        const size = attachmentBytes(dir, n);
        if (size === null) continue;
        seen.files.add(String(n.id));
        fileBytes += size;
      }
    }
  }
  return { seen, fileBytes, owners, userNames };
}

export function computePlan(
  db,
  {
    pipelines: ordered,
    exportDirs = {},
    looseDir = null,
    settings = {},
    uploadDir = null,
    dataDir = null,
    statfs,
  } = {},
) {
  const pipelines = Array.isArray(ordered)
    ? ordered.map(({ id, dir }) => ({ id: String(id), dir }))
    : Object.entries(exportDirs).map(([id, dir]) => ({ id, dir }));
  const dirs = [...pipelines, ...(looseDir ? [{ id: null, dir: looseDir }] : [])];
  const merges = simulate(
    db,
    dirs.map(d => d.dir),
    loadKeyIndex(db),
  );

  const taken = new Set(db.prepare('SELECT name FROM pipelines').pluck().all().map(norm));
  const targetOf = new Map(
    (Array.isArray(settings?.pipelines) ? settings.pipelines : []).map(p => [
      String(p?.id),
      typeof p?.targetName === 'string' ? p.targetName.trim() : '',
    ]),
  );
  const nameConflicts = [];
  for (const { id, dir } of pipelines) {
    const pipe = readExport(dir, 'pipeline', {});
    // воронка уже перенесена (карта этапов ведёт в живую воронку CRM): перенос дольёт в неё, имя не нужно
    if (mappedPipelineId(db, { ...pipe, id: pipe.id ?? id }) !== null) continue;
    const name = String(pipe.name ?? '').trim();
    const explicit = targetOf.get(String(id)) || '';
    const wanted = explicit || name;
    if (!wanted) continue;
    if (!taken.has(norm(wanted))) {
      taken.add(norm(wanted));
      continue;
    }
    const suggest = suggestName(wanted, taken, pipe.source);
    taken.add(norm(suggest));
    nameConflicts.push({ id: Number(id), name, suggest, ...(explicit ? { explicit: true } : {}) });
  }

  const { seen, fileBytes, owners, userNames } = tally(dirs);
  const chosen = settings?.users ?? {};
  const unmappedUsers = [...owners]
    .filter(id => id !== null && id !== undefined && id !== 0 && !chosen[String(id)])
    .map(id => ({ srcId: String(id), name: userNames.get(String(id)) || `#${id}` }))
    .sort((a, b) => byNumber(a.srcId, b.srcId));

  const diskDir = uploadDir ?? dataDir ?? dirs[0]?.dir ?? process.cwd();
  const diskFree = freeSpace(statfs ?? fs.statfsSync, diskDir);
  return {
    counts: {
      deals: seen.deals.size,
      contacts: seen.contacts.size,
      companies: seen.companies.size,
      notes: seen.notes.size,
      tasks: seen.tasks.size,
      files: seen.files.size,
      fileBytes,
    },
    merges,
    nameConflicts,
    unmappedUsers,
    diskFree,
    diskNeeded: Math.ceil(fileBytes * 1.1) + MARGIN,
  };
}
