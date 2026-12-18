// Переезд из ОМА, перенос воронки целиком. Порядок, как в tools/import/amo_load.py:
// сотрудники, поля, компании, контакты (loadPeople) → воронка и этапы → сделки и связи → история этапов → примечания,
// звонки, файлы → задачи → доступ к воронке. Работает внутри транзакции вызывающего (поток записи).
//   loadPipeline(db, { jobId, ownerId, exportDir, settings, index, uploadDir, pipeline: { id, archive, targetName } })
//   loadLoose(db, ctx) — то же без воронки и сделок: контакты и компании, не попавшие в сделки (exportLoose)
// → { pipelineId, counts: { deals, contacts, companies, notes, calls, files, tasks, history }, merges, opened,
//     stats: { dealsReused, pipelineReused } } — counts.deals считает и взятые по карте сделки (их число в dealsReused)
import { loadPeople } from './load-people.js';
import {
  createPipeline,
  loadDeals,
  loadHistory,
  loadNotes,
  loadTasks,
  openPipeline,
  phonesFromNotes,
  makeSkipped,
  readExport,
} from './load-deals.js';

function common(db, ctx) {
  const people = loadPeople(db, ctx);
  const { ownerId = null } = ctx;
  const user = src => (src === undefined || src === null ? null : (people.users.get(String(src)) ?? null));
  const dealOwner = src => user(src) ?? ownerId;
  return { people, user, dealOwner };
}

function rest(db, ctx, { people, user, dealOwner }, { deals, dealContact }, skipped) {
  const { jobId, exportDir, uploadDir = null } = ctx;
  const targets = { leads: deals, contacts: people.contacts, companies: people.companies };
  const { counts, noteTexts } = loadNotes(db, {
    jobId,
    exportDir,
    uploadDir,
    notes: readExport(exportDir, 'notes', {}),
    targets,
    user,
    dealContact,
    skipped,
  });
  phonesFromNotes(db, noteTexts, skipped);
  const tasks = loadTasks(db, {
    jobId,
    tasks: readExport(exportDir, 'tasks', []),
    taskTypes: readExport(exportDir, 'account', {}).task_types,
    targets,
    user,
    dealOwner,
    skipped,
  });
  return { ...counts, tasks };
}

// сделки и их история; список сделок и события живут только внутри этой функции
function loadLeads(db, ctx, c, { pipeline, stages, firstStage, skipped }) {
  const leads = readExport(ctx.exportDir, 'leads', []);
  const { deals, dealContact, reused } = loadDeals(db, {
    jobId: ctx.jobId,
    leads,
    stages,
    firstStage,
    people: c.people,
    dealOwner: c.dealOwner,
    skipped,
  });
  const history = loadHistory(db, {
    leads,
    events: readExport(ctx.exportDir, 'events', []),
    pipeline,
    stages,
    firstStage,
    deals,
    user: c.user,
    reused,
  });
  return { deals, dealContact, reused, history };
}

export function loadPipeline(db, ctx) {
  const { jobId, exportDir, pipeline: target = {}, ownerId = null } = ctx;
  const c = common(db, ctx);
  const skipped = makeSkipped();
  const pipelineJson = readExport(exportDir, 'pipeline', null);
  if (!pipelineJson) throw new Error('В выгрузке нет воронки (pipeline.json)');
  const pipeline = { ...pipelineJson, id: pipelineJson.id ?? target.id };
  // воронка, перенесённая прежним заданием, не создаётся заново: createPipeline отдаёт её (pipelineReused)
  const {
    pipelineId,
    stages,
    firstStage,
    reused: pipelineReused = false,
  } = createPipeline(db, {
    jobId,
    pipeline,
    target,
  });
  // большие списки держим только пока нужны: после каждого шага ссылка отпускается (память на воронке в десятки тысяч сделок)
  const { deals, dealContact, reused, history } = loadLeads(db, ctx, c, { pipeline, stages, firstStage, skipped });
  const done = rest(db, ctx, c, { deals, dealContact }, skipped);
  const opened = openPipeline(db, { pipelineId, ownerId, source: pipeline.source });
  return result(c, {
    pipelineId,
    deals: deals.size,
    history,
    done,
    opened,
    skipped,
    dealsReused: reused.size,
    pipelineReused,
  });
}

export function loadLoose(db, ctx) {
  const c = common(db, ctx);
  const skipped = makeSkipped();
  const done = rest(db, ctx, c, { deals: new Map(), dealContact: new Map() }, skipped);
  return result(c, { pipelineId: null, deals: 0, history: 0, done, opened: [], skipped, dealsReused: 0 });
}

// skipped — первые 200 пропущенных записей [{kind, srcId, reason}], skippedCount — сколько пропущено по видам (все)
function result(c, { pipelineId, deals, history, done, opened, skipped, dealsReused, pipelineReused = false }) {
  return {
    pipelineId,
    counts: {
      deals,
      contacts: c.people.contacts.size,
      companies: c.people.companies.size,
      notes: done.notes,
      calls: done.calls,
      files: done.files,
      tasks: done.tasks,
      history,
    },
    merges: c.people.merges,
    opened,
    skipped: skipped.list,
    skippedCount: skipped.count,
    stats: { dealsReused, pipelineReused },
  };
}
