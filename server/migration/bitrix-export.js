import fs from 'node:fs';
import path from 'node:path';
import { AmoError } from './amo-client.js';
import {
  downloadFiles,
  finish,
  MAX_FILE_BYTES,
  prepareDir,
  stepRunner,
  streamArrayStep,
  writePrivate,
} from './amo-export.js';
import {
  activity,
  addNotes,
  fieldsOf,
  key,
  person,
  record,
  stage,
  supported,
  task,
  unix,
  userId,
} from './bitrix-records.js';

// Обзор, маршруты и папки требуют положительного номера. У основной категории номер 0.
// 1 отводим лидам, категории 0, 1, … получают номера 2, 3, … только на экране и в путях.
export const LEADS = 1;
const kindOf = id => (id === LEADS ? 'lead' : 'deal');
const filterOf = id => (id === LEADS ? {} : { CATEGORY_ID: id - 2 });
const entityType = { deal: 2, lead: 1, contact: 3, company: 4 };
const slice = (rows, n = 50) =>
  Array.from({ length: Math.ceil(rows.length / n) }, (_, i) => rows.slice(i * n, (i + 1) * n));
const peopleSelect = ['*', 'UF_*', 'PHONE', 'EMAIL', 'WEB'];
const usersOf = async client =>
  (await Array.fromAsync(client.walk('user.get', { sort: 'ID', order: 'ASC' }))).map(r => ({
    id: userId(client.base, r.ID),
    name: person(r) || r.EMAIL || '#' + r.ID,
    email: r.EMAIL || '',
  }));

export async function bitrixOverview(client) {
  const categories = await Array.fromAsync(
    client.walk('crm.category.list', { entityTypeId: 2 }, { key: 'categories' }),
  );
  const pipelines = categories
    .sort((a, b) => a.sort - b.sort)
    .map(c => ({ id: Number(c.id) + 2, name: c.name, archived: false }));
  pipelines.push({ id: LEADS, name: 'Лиды Битрикс24', archived: false, leads: true });
  return {
    source: 'bitrix24',
    account: { name: new URL(client.base).hostname },
    pipelines,
    users: await usersOf(client),
  };
}

export async function bitrixCount(client, id) {
  const data = await client.call('crm.' + kindOf(id) + '.list', { select: ['ID'], filter: filterOf(id), start: 0 });
  return Number(data.total ?? data.result.length);
}

// Битрикс24 выдаёт связи и комментарии по одной карточке. Обходим до 50 карточек за запрос,
// для тех, у кого остались страницы, повторяем только их команды.
async function forCards(client, items, method, params, consume) {
  for (const chunk of slice(items)) {
    let queue = chunk.map(item => ({ item, start: 0 }));
    while (queue.length) {
      const results = await client.batch(queue.map(({ item, start }) => [method, { ...params(item), start }]));
      const more = [];
      results.forEach(({ result, next }, i) => {
        const { item, start } = queue[i];
        const rows = method === 'tasks.task.list' ? result.tasks : result;
        if (!Array.isArray(rows)) throw new AmoError('Битрикс24 не вернул список для ' + method);
        consume(item, rows);
        if (next != null) {
          if (!(Number(next) > start)) throw new AmoError('Битрикс24 повторил страницу ' + method);
          more.push({ item, start: Number(next) });
        }
      });
      queue = more;
    }
  }
}

async function deals(client, id, fields, sources) {
  const kind = kindOf(id);
  const items = [];
  // Проверяем все доступные направления, даже если владелец выбрал только лиды.
  // Сам статус «Сконвертирован» не доказывает, что сделка существует.
  const converted = new Set();
  if (id === LEADS)
    for await (const d of client.walk(
      'crm.deal.list',
      { filter: { '>LEAD_ID': 0 }, select: ['ID', 'LEAD_ID'] },
      { byId: true },
    ))
      if (Number(d.LEAD_ID) > 0) converted.add(String(d.LEAD_ID));
  const select = id === LEADS ? peopleSelect : ['*', 'UF_*'];
  for await (const r of client.walk('crm.' + kind + '.list', { select, filter: filterOf(id) }, { byId: true })) {
    if (!converted.has(String(r.ID))) items.push(record(client.base, kind, r, fields, sources));
  }
  if (id !== LEADS)
    await forCards(
      client,
      items,
      'crm.deal.contact.items.get',
      item => ({ id: item.remoteId }),
      (item, rows) => {
        const contacts = item._embedded.contacts;
        for (const c of rows) {
          const id = key(client.base, 'contact', c.CONTACT_ID);
          const old = contacts.find(link => link.id === id);
          if (old) old.is_main = c.IS_PRIMARY === 'Y';
          else contacts.push({ id, is_main: c.IS_PRIMARY === 'Y' });
        }
      },
    );
  return items;
}

async function* people(client, kind, fields, linked, skip) {
  const filters = linked
    ? slice([...new Set(linked.map(x => x.id.split(':').at(-1)))]).map(ids => ({ '@ID': ids }))
    : [{}];
  for (const filter of filters) {
    for await (const r of client.walk('crm.' + kind + '.list', { filter, select: peopleSelect }, { byId: true })) {
      if (!skip?.has(key(client.base, kind, r.ID))) yield record(client.base, kind, r, fields);
    }
  }
}

async function timeline(client, items) {
  const notes = [];
  for (const item of items) {
    const files = item.files.map(f => ({ ...f, entityTypeId: entityType[item.kind], owner: item.remoteId }));
    addNotes(notes, item, 'fields', 0, item.fallback.join('\n'), item.created_by, item.created_at, files);
  }
  await forCards(
    client,
    items.filter(x => x.kind !== 'leadContact'),
    'crm.timeline.comment.list',
    item => ({ filter: { ENTITY_TYPE: item.kind, ENTITY_ID: item.remoteId }, order: { ID: 'ASC' } }),
    (item, rows) => {
      for (const r of rows) {
        const files = Object.values(r.FILES || {}).map(f => ({ id: f.id ?? f.ID, original_name: f.name || f.NAME }));
        addNotes(notes, item, 'timeline', r.ID, r.COMMENT, userId(client.base, r.AUTHOR_ID), unix(r.CREATED), files);
      }
    },
  );
  return notes;
}

async function work(client, items) {
  const tasks = [],
    notes = [];
  const linked = new Map();
  const link = item => (item.kind === 'lead' ? 'L_' : 'D_') + item.remoteId;
  await forCards(
    client,
    items,
    'tasks.task.list',
    item => ({
      filter: { UF_CRM_TASK: link(item) },
      order: { ID: 'ASC' },
      select: [
        'ID',
        'TITLE',
        'DESCRIPTION',
        'DEADLINE',
        'STATUS',
        'CLOSED_DATE',
        'CHANGED_DATE',
        'CREATED_DATE',
        'CREATED_BY',
        'RESPONSIBLE_ID',
        'UF_CRM_TASK',
      ],
    }),
    (item, rows) => {
      const ids = linked.get(item.id) ?? new Set();
      for (const t of rows) {
        const links = t.ufCrmTask ?? t.ufCRMTask ?? [];
        if (!(Array.isArray(links) ? links : [links]).includes(link(item))) continue;
        tasks.push(task(client.base, item, t));
        ids.add(String(t.id));
      }
      linked.set(item.id, ids);
    },
  );
  await forCards(
    client,
    items,
    'crm.activity.list',
    item => ({
      filter: { BINDINGS: [{ OWNER_TYPE_ID: entityType[item.kind], OWNER_ID: item.remoteId }] },
      order: { ID: 'ASC' },
      select: ['*'],
    }),
    (item, rows) => {
      for (const r of rows) activity(client.base, item, r, notes, tasks, linked.get(item.id));
    },
  );
  return { tasks, notes };
}

// Ссылки с подписью не попадают в JSON на диске. При повторе получаем новую ссылку по номеру файла.
// https://apidocs.bitrix24.ru/api-reference/files/how-to-download-files.html
async function fileLink(client, p) {
  if (!/^\d+$/.test(String(p.id))) return {};
  if (!p.field) {
    const { result } = await client.call('disk.file.get', { id: p.id });
    return { href: result.DOWNLOAD_URL, name: result.NAME, size: result.SIZE };
  }
  const { result } = await client.call('crm.item.get', {
    entityTypeId: p.entityTypeId,
    id: p.owner,
    useOriginalUfNames: 'Y',
  });
  const file = [result.item?.[p.field]].flat().find(f => String(f?.id) === String(p.id));
  return { href: file?.urlMachine, name: file?.name, size: file?.size };
}

export async function exportBitrix(
  client,
  id,
  dir,
  {
    files = 'open',
    statfs = fs.statfsSync,
    onProgress,
    skipContacts,
    skipCompanies,
    maxFileBytes = MAX_FILE_BYTES,
    overview,
  } = {},
) {
  await prepareDir(dir);
  const step = stepRunner(dir, onProgress);
  const loose = id == null;
  const kind = kindOf(id);
  const info = overview ?? (await bitrixOverview(client));
  await step('users', async () => info.users);
  await step('account', async () => ({
    task_types: [
      { id: 1, name: 'Дело' },
      { id: 2, name: 'Задача' },
    ],
  }));
  const fields = await step('bitrix_fields', async () => {
    const out = {};
    for (const k of [...(loose ? [] : [kind]), 'contact', 'company']) {
      const { result } = await client.call('crm.' + k + '.fields');
      out[k] = fieldsOf(client.base, k, result);
    }
    return out;
  });
  const customFields = await step('custom_fields', async () => ({
    leads: supported(fields[kind] ?? []),
    contacts: supported(fields.contact),
    companies: supported(fields.company),
  }));
  const closedLeadIds = new Set();
  let leads = [];
  if (!loose) {
    const pipe = await step('pipeline', async () => {
      const entity = id === LEADS ? 'STATUS' : id === 2 ? 'DEAL_STAGE' : 'DEAL_STAGE_' + (id - 2);
      const rows = await Array.fromAsync(
        client.walk('crm.status.list', { filter: { ENTITY_ID: entity }, order: { SORT: 'ASC' } }),
      );
      return {
        id: key(client.base, 'pipeline', id),
        source: 'Битрикс24',
        name: info.pipelines.find(p => p.id === id)?.name,
        _embedded: { statuses: rows.map(stage) },
      };
    });
    leads = await step('leads', async () => {
      const rows = await Array.fromAsync(client.walk('crm.status.list', { filter: { ENTITY_ID: 'SOURCE' } }));
      return deals(client, id, fields[kind], new Map(rows.map(r => [r.STATUS_ID, r.NAME])));
    });
    const stages = new Map(pipe._embedded.statuses.map(s => [s.id, s.kind]));
    for (const item of leads) {
      if (!stages.has(item.status_id))
        throw new AmoError('Битрикс24 не вернул стадию карточки № ' + item.remoteId + '. Проверьте права на воронку');
      if (stages.get(item.status_id) !== 'active') closedLeadIds.add(item.id);
    }
  }
  // Карточки пишем по мере получения. Для комментариев и связей достаточно номеров,
  // для своих полей — только остатков, не поместившихся в основной формат.
  function writePeople(name, iterable) {
    return streamArrayStep(
      dir,
      name,
      iterable,
      () => true,
      onProgress,
      ({ id, remoteId, kind, files, fallback, created_by, created_at, _embedded }) => ({
        id,
        remoteId,
        kind,
        files,
        fallback,
        created_by,
        created_at,
        _embedded,
      }),
    );
  }
  async function* allContacts() {
    const linked = loose ? null : leads.flatMap(l => (l.contact ? [] : l._embedded.contacts));
    yield* people(client, 'contact', fields.contact, linked, skipContacts);
    for (const lead of leads) if (lead.contact) yield lead.contact;
  }
  const contacts = await writePeople('contacts', allContacts());
  const companies = await writePeople(
    'companies',
    people(
      client,
      'company',
      fields.company,
      loose ? null : [...leads, ...contacts].flatMap(x => x._embedded.companies),
      skipCompanies,
    ),
  );
  const { tasks, notes: communications } = await step('bitrix_work', () => work(client, leads));
  await step('tasks', async () => tasks);
  const allNotes = await step('bitrix_notes', async () => ({
    leads: [...(await timeline(client, leads)), ...communications],
    contacts: await timeline(client, contacts),
    companies: await timeline(client, companies),
  }));
  // При пересчёте плана уже скачанные файлы могут оказаться исключены. Загрузчик
  // видит только выбранные вложения, а исходный список остаётся для следующего пересчёта.
  const notes = Object.fromEntries(
    Object.entries(allNotes).map(([name, rows]) => [
      name,
      rows.filter(
        n =>
          n.note_type !== 'attachment' ||
          (files !== 'none' && !(files === 'open' && name === 'leads' && closedLeadIds.has(n.entity_id))),
      ),
    ]),
  );
  const fetched = await downloadFiles(client, dir, notes, null, {
    files,
    closedLeadIds,
    onProgress,
    statfs,
    maxFileBytes,
    resolveFile: p => fileLink(client, p),
  });
  // В поле-файле имя бывает только у свежего ответа crm.item.get. Сохраняем его для пересчёта.
  if (fetched.got) await writePrivate(path.join(dir, 'bitrix_notes.json'), JSON.stringify(allNotes));
  await writePrivate(path.join(dir, 'notes.json'), JSON.stringify(notes));
  return finish(
    dir,
    step,
    loose ? { loose: true } : { pipeline_id: id },
    fetched,
    {
      leads: leads.length,
      contacts: contacts.length,
      companies: companies.length,
      tasks: tasks.length,
      notes: Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, v.length])),
    },
    customFields,
  );
}
