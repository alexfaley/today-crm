// Выгрузка из ОМА для «Переезда из ОМА»: порт tools/import/amo_export.py на клиент amo-client.js. Только чтение.
// Папка задания и имена файлов те же, что у Python-выгрузки, чтобы оба загрузчика читали одну папку:
// account, users, pipeline, custom_fields, leads, contacts, companies, notes, tasks, events (.json),
// files/<id примечания>, files_failed.json, files_retry.json (только у этой выгрузки), summary.json. Папка 700, файлы 600 (там персональные данные).
// Продолжение: готовый JSON шага не запрашивается заново, лежащий в files/ файл не качается.
// AmoAuthError (токен не принят) идёт наружу. Сбои при скачивании файла делятся по причине:
// - окончательные (404 и 410, запрет, чужой хост или переход, предел размера, нет ссылки) → files_failed.json, при
//   продолжении не спрашиваются;
// - временные (сеть, срок запроса, 429 и 5xx после всех попыток, обрыв тела) → files_retry.json, продолжение качает их
//   снова, скачанный уходит в files/.
// 401/403 на сведениях одного файла: токен проверяется запросом аккаунта (не чаще раза в TOKEN_CHECK_MS). Аккаунт
// отвечает — нет доступа к самому файлу, он окончательный сбой; аккаунт тоже 401/403 — AmoAuthError наружу.
// Ошибка диска CRM (нет места, нет прав) останавливает выгрузку сразу (ExportDiskError), в счёт сбоев ОМА не идёт.
// Место проверяется перед каждым файлом (statfs папки выгрузки): после файла на диске должен остаться запас
// diskReserve (1 ГБ, MIGRATION_DISK_RESERVE_MB — другой запас в МБ). Размер файла — из сведений хранилища (size), нет его — предел
// MAX_FILE_BYTES. Не хватает — ExportDiskError «мало места»: скачанное остаётся, повтор продолжит с того же места.
// Файл качается потоком в files/<id>.tmp и переименовывается после удачи; сбой или отмена удаляют .tmp.
// Файл больше MAX_FILE_BYTES (по сведениям хранилища или по ходу скачивания) — окончательный сбой.
// Номер примечания — только цифры (как у загрузчика): иначе файл не качается, запись в files_failed.
// Старое вложение (у примечания нет file_uuid) качается со своего аккаунта по file_name (amo-client.js, withToken).
// Сбой с soft: true (неразрешённый переход, 403 корзины) пишется в files_failed, но следующий проход спросит снова.
// В отчёт идёт короткая причина (fileReason): без адресов и ответа ОМА.
// FILE_OUTAGE_AFTER временных сбоев подряд — ОМА лежит: выгрузка воронки обрывается AmoError с transient: true,
// summary.json не пишется (воронка не выгружена), готовые файлы и оба списка остаются на диске.
import { ProxyError } from './egress.js';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AmoAuthError, AmoError } from './amo-client.js';

export const FILE_OUTAGE_AFTER = 20;
// Версия правил скачивания файлов. Сбои в files_failed.json и summary.json несут её (v, files_version): сбой
// прежней версии при продолжении спрашивается снова, выгруженная прежней версией воронка выгружается заново
// (готовый JSON не запрашивается, скачанные файлы не качаются). 2 — старые вложения без file_uuid.
export const FILES_VERSION = 2;
const TOKEN_CHECK_MS = 60_000;
const DISK_CODES = new Set(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'EMFILE', 'ENFILE']);

const sizeText = bytes => {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace('.', ',')} ГБ`;
  return `${Math.ceil(n / 1024 ** 2)} МБ`;
};

/** Ошибка диска CRM при записи выгрузки. Текст без пути: только код или числа свободного места. */
export class ExportDiskError extends Error {
  // space: { free, need } — проверка места перед файлом: свободно free байт, нужно need (файл и запас)
  constructor(code, space = null) {
    super(
      space
        ? `Выгрузка остановилась: на диске CRM мало места (свободно ${sizeText(space.free)}, для следующего файла ` +
            `с запасом нужно ${sizeText(space.need)}). Освободите место и повторите выгрузку: она продолжится с того же места`
        : `Выгрузка остановилась: на диске CRM нет места или нет доступа к папке выгрузки (${code}). ` +
            'Освободите место и повторите выгрузку: она продолжится с того же места',
    );
    this.name = 'ExportDiskError';
    this.code = code;
  }
}
export const isDiskError = error => error instanceof ExportDiskError || DISK_CODES.has(error?.code);

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
const RESERVE_BYTES = 1024 ** 3;

/** Запас места, который выгрузка оставляет на диске (там же база CRM и вложения): 1 ГБ, чтобы база могла писать.
 *  MIGRATION_DISK_RESERVE_MB — другой запас в МБ (0 и больше), для тестов и обслуживания. */
export function diskReserve() {
  const mb = Number.parseInt(process.env.MIGRATION_DISK_RESERVE_MB, 10);
  return Number.isInteger(mb) && mb >= 0 ? mb * 1024 * 1024 : RESERVE_BYTES;
}

// место перед файлом: свободно не меньше bytes + запас, иначе ExportDiskError «мало места»
function checkSpace(statfs, dir, bytes) {
  const st = statfs(dir);
  const free = Number(st.bavail) * Number(st.bsize);
  const need = bytes + diskReserve();
  if (free < need) throw new ExportDiskError('ENOSPC', { free, need });
}
const CLOSED_STATUSES = new Set([142, 143]);
const ENTITIES = ['leads', 'contacts', 'companies'];

const chunks = (items, n) => {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
};
const collect = async iter => {
  const out = [];
  for await (const x of iter) out.push(x);
  return out;
};
const sortedUnique = ids => [...new Set(ids)].sort((a, b) => a - b);

export async function writePrivate(file, data) {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, file);
}

export async function prepareDir(dir) {
  await fs.mkdir(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  await fs.chmod(path.join(dir, 'files'), 0o700);
}

// Шаг выгрузки: готовый файл читается, иначе шаг считается и сохраняется.
export function stepRunner(dir, onProgress) {
  return async (name, compute) => {
    const file = path.join(dir, `${name}.json`);
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    onProgress?.({ step: name });
    const data = await compute();
    await writePrivate(file, JSON.stringify(data, null, 1));
    return data;
  };
}

// Поток в JSON-массив: записи пишутся по мере прихода, в памяти остаются только номера оставленных.
// Готовый файл читается (шаг продолжается), недописанный лежит как .tmp и перезаписывается.
export async function streamArrayStep(dir, name, iterable, keep, onProgress, project = item => item.id) {
  const file = path.join(dir, `${name}.json`);
  try {
    const done = JSON.parse(await fs.readFile(file, 'utf8'));
    return done.map(project);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  onProgress?.({ step: name });
  const tmp = `${file}.tmp`;
  const handle = await fs.open(tmp, 'w', 0o600);
  const ids = [];
  try {
    await handle.chmod(0o600);
    await handle.write('[');
    let buf = '';
    for await (const item of iterable) {
      if (!keep(item)) continue;
      buf += `${ids.length ? ',' : ''}\n${JSON.stringify(item, null, 1)}`;
      ids.push(project(item));
      if (buf.length > 8 * 1024) {
        await handle.write(buf);
        buf = '';
      }
    }
    await handle.write(`${buf}${ids.length ? '\n' : ''}]`);
  } finally {
    await handle.close();
  }
  await fs.rename(tmp, file);
  return ids;
}

const exists = async p => !!(await fs.stat(p).catch(() => null));

/** Название аккаунта, сотрудники и воронки для экрана выбора. */
export async function fetchOverview(client) {
  const account = await client.get('/api/v4/account');
  const users = await collect(client.walk('/api/v4/users', 'users'));
  const data = await client.get('/api/v4/leads/pipelines');
  return {
    account: { name: account?.name ?? '', subdomain: account?.subdomain ?? '' },
    users: users.map(u => ({ id: u.id, name: u.name, email: u.email })),
    pipelines: (data?._embedded?.pipelines ?? []).map(p => ({ id: p.id, name: p.name, archived: !!p.is_archive })),
  };
}

/** Число сделок воронки. Сделки только считаются, в памяти не копятся: воронка бывает на десятки тысяч. */
export async function countLeads(client, pipelineId) {
  let count = 0;
  for await (const lead of client.walk('/api/v4/leads', 'leads', { 'filter[pipeline_id]': pipelineId }, 250))
    if (lead) count++;
  return count;
}

async function commonSteps(client, step) {
  const account = await step('account', async () => {
    const a = await client.get('/api/v4/account', { with: 'task_types,drive_url' });
    return { task_types: a?._embedded?.task_types ?? [], drive_url: a?.drive_url ?? null };
  });
  await step('users', () => collect(client.walk('/api/v4/users', 'users')));
  const customFields = await step('custom_fields', async () => {
    const out = {};
    for (const ent of ENTITIES) out[ent] = await collect(client.walk(`/api/v4/${ent}/custom_fields`, 'custom_fields'));
    return out;
  });
  return { account, customFields };
}

async function byIds(client, step, name, ids, size, extra = {}) {
  const out = [];
  for (const ch of chunks(ids, size))
    out.push(...(await collect(client.walk(`/api/v4/${name}`, name, { ...extra, 'filter[id][]': ch }))));
  return out;
}

async function notesAndTasks(client, step, idsByEntity) {
  const notes = await step('notes', async () => {
    const out = { leads: [], contacts: [], companies: [] };
    for (const ent of ENTITIES) {
      for (const ch of chunks(idsByEntity[ent], 50)) {
        out[ent].push(...(await collect(client.walk(`/api/v4/${ent}/notes`, 'notes', { 'filter[entity_id][]': ch }))));
      }
    }
    return out;
  });
  const tasks = await step('tasks', async () => {
    const out = [];
    for (const ent of ENTITIES) {
      for (const ch of chunks(idsByEntity[ent], 50)) {
        out.push(
          ...(await collect(
            client.walk('/api/v4/tasks', 'tasks', { 'filter[entity_type]': ent, 'filter[entity_id][]': ch }),
          )),
        );
      }
    }
    return out;
  });
  return { notes, tasks };
}

// Файла нет и не будет: у примечания нет ссылки или хранилища.
class FileGone extends Error {}
const isTransient = error => (error instanceof AmoError ? error.transient === true : !(error instanceof FileGone));

const clip = error => String(error?.message ?? error).slice(0, 120);
// имя старого вложения → путь /download/<имя>: «.», «..» и битый Юникод — не имя файла
function legacyPath(name) {
  if (typeof name !== 'string' || !name) throw new FileGone('у примечания нет файла');
  if (name === '.' || name === '..' || name.length > 1000) throw new FileGone('неверное имя файла');
  try {
    return `/download/${encodeURIComponent(name)}`;
  } catch {
    throw new FileGone('неверное имя файла');
  }
}

// Причина для отчёта: коротко и без адресов и ответа ОМА (их человеку не разобрать).
function fileReason(error, maxFileBytes) {
  if (error instanceof FileGone) return error.message;
  if (error?.tooBig) return `файл больше ${sizeText(maxFileBytes)}`;
  const status = Number(error?.status) || 0;
  if (status === 404 || status === 410) return 'удалён в ОМА';
  if (!(error instanceof AmoError)) return clip(error);
  if (error.soft && !status) return clip(error);
  // 403 корзины и после повтора с новой ссылкой: следующий проход спросит снова (soft)
  if (error.soft && status === 403) return 'ссылка ОМА на файл не открылась (403)';
  if (isTransient(error)) return status ? `ОМА не ответила (${status})` : 'ОМА не ответила';
  if (status) return `ОМА не отдала файл (${status})`;
  return clip(error);
}

async function readList(dir, name) {
  try {
    const list = JSON.parse(await fs.readFile(path.join(dir, `${name}.json`), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function writeLists(dir, failed, retry) {
  await writePrivate(path.join(dir, 'files_failed.json'), JSON.stringify(failed, null, 1));
  await writePrivate(path.join(dir, 'files_retry.json'), JSON.stringify(retry, null, 1));
}

// Вложения из примечаний → files/<id примечания>. files: 'all' | 'open' (без закрытых сделок) | 'none'.
export async function downloadFiles(
  client,
  dir,
  notes,
  driveUrl,
  { files, closedLeadIds, onProgress, statfs, maxFileBytes, resolveFile },
) {
  if (files === 'none') return { got: 0, failed: [], retry: [] };
  const todo = [];
  for (const ent of ENTITIES) {
    for (const n of notes[ent]) {
      if (n.note_type !== 'attachment') continue;
      if (files === 'open' && ent === 'leads' && closedLeadIds.has(n.entity_id)) continue;
      todo.push(n);
    }
  }
  // окончательные сбои прошлых проходов второй раз не спрашиваются; сбои прежних правил и soft — спрашиваются
  const gone = new Map(
    (await readList(dir, 'files_failed')).filter(f => f.v === FILES_VERSION && !f.soft).map(f => [f.note_id, f]),
  );
  let got = 0;
  let done = 0;
  let inRow = 0;
  let tokenOkAt = -Infinity;
  // 401/403 на файле: токен жив (аккаунт отвечает) — нет доступа к файлу; иначе AmoAuthError аккаунта наружу
  // 401 проверяется всегда: токен мог истечь минуту назад; 403 — не чаще раза в TOKEN_CHECK_MS
  const fileDenied = async error => {
    if (error.status === 401 || Date.now() - tokenOkAt > TOKEN_CHECK_MS) {
      try {
        if (resolveFile) await client.call('crm.category.list', { entityTypeId: 2 });
        else await client.get('/api/v4/account');
      } catch (check) {
        if (check instanceof AmoAuthError || check instanceof ProxyError) throw check;
        // проверить токен не вышло (ОМА не ответила): файл остаётся на повтор
        return new AmoError(`нет ответа при проверке доступа к файлу: ${check?.message ?? check}`, { transient: true });
      }
      tokenOkAt = Date.now();
    }
    return new FileGone(`нет доступа к файлу${error.status ? ` (${error.status})` : ''}`);
  };
  const failed = [];
  const retry = [];
  for (const n of todo) {
    const p = n.params || {};
    // номер примечания идёт в имя файла: только цифры
    if (!/^\d+$/.test(String(n.id))) {
      failed.push({
        note_id: String(n.id).slice(0, 40),
        name: p.original_name,
        error: 'неверный номер примечания',
        v: FILES_VERSION,
      });
      done += 1;
      onProgress?.({ step: 'files', done, total: todo.length });
      continue;
    }
    const target = path.join(dir, 'files', String(n.id));
    const part = `${target}.tmp`;
    if (gone.has(n.id)) {
      failed.push(gone.get(n.id));
    } else if (await exists(target)) {
      got += 1;
    } else {
      // ссылка ОМА на файл: свежая на каждый вызов (подпись корзины S3 живёт недолго)
      const fetchFile = async () => {
        // старое вложение (нет file_uuid) отдаёт сам аккаунт по имени файла, с токеном; новое — хранилище drive_url
        let href;
        let size = NaN;
        const legacy = !resolveFile && !p.file_uuid;
        if (resolveFile) {
          const info = await resolveFile(p);
          href = info.href;
          if (!href) throw new FileGone('Битрикс24 не дал ссылку на скачивание');
          size = Number(info.size);
          if (info.name) p.original_name = info.name;
        } else if (legacy) {
          href = legacyPath(p.file_name);
        } else {
          if (!driveUrl) throw new FileGone('нет адреса хранилища файлов');
          const info = await client.get(`${driveUrl}/v1.0/files/${encodeURIComponent(p.file_uuid)}`);
          const links = info?._links ?? {};
          href = (links.download_version || links.download || {}).href;
          if (!href) throw new FileGone('нет ссылки на скачивание');
          size = Number(info?.size);
        }
        const known = Number.isFinite(size) && size >= 0;
        if (known && size > maxFileBytes) throw new FileGone(`файл больше ${sizeText(maxFileBytes)}`);
        checkSpace(statfs, dir, known ? size : maxFileBytes);
        try {
          await client.download(href, { maxBytes: maxFileBytes, to: part, withToken: legacy });
          await fs.rename(part, target);
        } catch (error) {
          await fs.rm(part, { force: true }).catch(() => {});
          throw error;
        }
      };
      try {
        try {
          await fetchFile();
        } catch (first) {
          // 403 корзины после перехода — чаще всего истекла подпись ссылки: сразу один повтор с новой ссылкой от ОМА
          if (!(first?.soft && first.status === 403)) throw first;
          await fetchFile();
        }
        got += 1;
        inRow = 0;
      } catch (caught) {
        let error = caught;
        // Запрет конкретного хранилища относится к файлу. Сбой самого прокси останавливает выгрузку.
        if (caught instanceof ProxyError) {
          if (caught.status !== 403) throw caught;
          error = new FileGone('Прокси облака запретил доступ к файлу (403). Обратитесь к администратору облака');
        }
        if (error instanceof AmoAuthError) error = await fileDenied(error);
        if (isDiskError(error)) throw error instanceof ExportDiskError ? error : new ExportDiskError(error.code);
        const entry = {
          note_id: n.id,
          name: p.original_name || p.file_name,
          error:
            resolveFile && !error?.tooBig
              ? error instanceof AmoError || error instanceof FileGone
                ? clip(error)
                : 'Не удалось скачать файл Битрикс24'
              : fileReason(error, maxFileBytes),
          v: FILES_VERSION,
        };
        if (error?.soft) entry.soft = true;
        if (!isTransient(error)) {
          failed.push(entry);
          inRow = 0;
        } else {
          retry.push(entry);
          inRow += 1;
          if (inRow >= FILE_OUTAGE_AFTER) {
            const keep = new Map(gone);
            for (const f of failed) keep.set(f.note_id, f);
            await writeLists(dir, [...keep.values()], retry);
            throw new AmoError(
              `Хранилище файлов ${resolveFile ? 'Битрикс24' : 'ОМА'} не отвечает: ${inRow} файлов подряд не скачались (${clip(error)})`,
              {
                transient: true,
              },
            );
          }
        }
      }
    }
    done += 1;
    onProgress?.({ step: 'files', done, total: todo.length });
  }
  return { got, failed, retry };
}

export async function finish(dir, step, extra, { got, failed, retry }, counts, customFields) {
  await writeLists(dir, failed, retry);
  const summary = {
    ...extra,
    exported_at: new Date().toISOString().slice(0, 19),
    ...counts,
    files: got,
    files_failed: failed.length,
    files_retry: retry.length,
    files_soft: failed.filter(f => f.soft).length,
    files_version: FILES_VERSION,
    custom_fields: Object.fromEntries(Object.entries(customFields).map(([k, v]) => [k, v.length])),
  };
  await writePrivate(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 1));
  return summary;
}

/** Выгрузка одной воронки в папку dir. Возвращает summary (он же лежит в summary.json). */
export async function exportPipeline(
  client,
  pipelineId,
  dir,
  { files = 'open', onProgress, statfs = fsSync.statfsSync, maxFileBytes = MAX_FILE_BYTES } = {},
) {
  await prepareDir(dir);
  const step = stepRunner(dir, onProgress);
  const { account, customFields } = await commonSteps(client, step);
  await step('pipeline', () => client.get(`/api/v4/leads/pipelines/${encodeURIComponent(pipelineId)}`));

  const leads = await step('leads', () =>
    collect(client.walk('/api/v4/leads', 'leads', { 'filter[pipeline_id]': pipelineId, with: 'contacts' })),
  );
  const leadIds = leads.map(l => l.id);
  const embedded = (l, key) => l._embedded?.[key] ?? [];
  const contactIds = sortedUnique(leads.flatMap(l => embedded(l, 'contacts').map(c => c.id)));
  const leadCompanyIds = leads.flatMap(l => embedded(l, 'companies').map(c => c.id));

  const contacts = await step('contacts', () => byIds(client, step, 'contacts', contactIds, 200));
  const companyIds = sortedUnique([
    ...leadCompanyIds,
    ...contacts.flatMap(x => embedded(x, 'companies').map(c => c.id)),
  ]);
  const companies = await step('companies', () => byIds(client, step, 'companies', companyIds, 200));

  const { notes, tasks } = await notesAndTasks(client, step, {
    leads: leadIds,
    contacts: contactIds,
    companies: companyIds,
  });

  const events = await step('events', async () => {
    const out = [];
    for (const ch of chunks(leadIds, 10)) {
      for (const type of ['lead_status_changed', 'lead_added']) {
        out.push(
          ...(await collect(
            client.walk(
              '/api/v4/events',
              'events',
              { 'filter[type]': type, 'filter[entity]': 'lead', 'filter[entity_id][]': ch },
              100,
            ),
          )),
        );
      }
    }
    return out;
  });

  const closedLeadIds = new Set(leads.filter(l => CLOSED_STATUSES.has(l.status_id)).map(l => l.id));
  const fetched = await downloadFiles(client, dir, notes, account.drive_url, {
    files,
    closedLeadIds,
    onProgress,
    statfs,
    maxFileBytes,
  });
  return finish(
    dir,
    step,
    { pipeline_id: Number(pipelineId) },
    fetched,
    {
      leads: leads.length,
      contacts: contacts.length,
      companies: companies.length,
      notes: Object.fromEntries(ENTITIES.map(k => [k, notes[k].length])),
      tasks: tasks.length,
      events: events.length,
    },
    customFields,
  );
}

/** Все контакты и компании аккаунта, кроме уже выгруженных (skipContacts, skipCompanies — Set номеров). */
export async function exportLoose(
  client,
  dir,
  {
    skipContacts = new Set(),
    skipCompanies = new Set(),
    files = 'open',
    onProgress,
    statfs = fsSync.statfsSync,
    maxFileBytes = MAX_FILE_BYTES,
  } = {},
) {
  await prepareDir(dir);
  const step = stepRunner(dir, onProgress);
  const { account, customFields } = await commonSteps(client, step);
  const contactIds = sortedUnique(
    await streamArrayStep(
      dir,
      'contacts',
      client.walk('/api/v4/contacts', 'contacts'),
      c => !skipContacts.has(c.id),
      onProgress,
    ),
  );
  const companyIds = sortedUnique(
    await streamArrayStep(
      dir,
      'companies',
      client.walk('/api/v4/companies', 'companies'),
      c => !skipCompanies.has(c.id),
      onProgress,
    ),
  );
  const { notes, tasks } = await notesAndTasks(client, step, {
    leads: [],
    contacts: contactIds,
    companies: companyIds,
  });
  const fetched = await downloadFiles(client, dir, notes, account.drive_url, {
    files,
    closedLeadIds: new Set(),
    onProgress,
    statfs,
    maxFileBytes,
  });
  return finish(
    dir,
    step,
    { loose: true },
    fetched,
    {
      contacts: contactIds.length,
      companies: companyIds.length,
      notes: Object.fromEntries(ENTITIES.map(k => [k, notes[k].length])),
      tasks: tasks.length,
    },
    customFields,
  );
}
