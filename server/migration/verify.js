// Переезд из ОМА, сверка после воронки. Только чтение.
//   verifyPipeline(db, exportDir, pipelineId) → { rows: [{ what, amo, crm, ok }], sample: [{ dealSrcId, field, amo, crm, ok }] }
// rows: числа из выгрузки против числа записей, которые стоят в CRM по migration_map (живые, не в корзине). Запись ОМА,
// склеенная с другой, находит свою карточку по карте, поэтому «Контакты» сходятся по числу записей ОМА, а строка «карточек
// CRM после склейки» считает отдельные карточки: склеенный контакт ОМА второй раз не считается (их не больше, чем записей).
// sample: первые 10 сделок по номеру в ОМА, сверка поле в поле: название, сумма, этап, ответственный, свои поля.
// Сделки, которые перенос не создавал, а взял по карте (dealsReused), считаются так же: сверка идёт по карте.
import { readExport } from './load-deals.js';
import { TYPE_MAP, fieldValue } from './load-people.js';

const SAMPLE = 10;
const cut = (text, n) =>
  Array.from(String(text ?? ''))
    .slice(0, n)
    .join('');
const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();

export function verifyPipeline(db, exportDir, pipelineId, { skippedCount = {} } = {}) {
  const read = (name, fallback) => readExport(exportDir, name, fallback);
  const leads = read('leads', []);
  const pipeline = read('pipeline', {});
  const customFields = read('custom_fields', {});
  const amoUsers = new Map(read('users', []).map(u => [String(u.id), u.name]));
  const notes = read('notes', {});
  const tasks = read('tasks', []);

  const aliveDeal = db.prepare('SELECT * FROM deals WHERE id=? AND deleted_at IS NULL');
  const table = { contact: 'contacts', company: 'companies' };
  const aliveOther = Object.fromEntries(
    Object.entries(table).map(([k, t]) => [
      k,
      db.prepare(`SELECT id FROM ${t} WHERE id=? AND deleted_at IS NULL`).pluck(),
    ]),
  );
  // запросы готовятся один раз: сверка идёт по каждому примечанию и задаче внутри транзакции воронки
  const mapStmt = db.prepare('SELECT crm_id FROM migration_map WHERE kind=? AND src_id=?').pluck();
  const mapped = (kind, src) => mapStmt.get(kind, String(src));
  const aliveTask = db.prepare('SELECT 1 FROM tasks WHERE id=? AND deleted_at IS NULL');
  const hasHistory = db.prepare('SELECT 1 FROM deal_stage_history WHERE deal_id=?');
  const stageNameOf = db.prepare('SELECT name FROM stages WHERE id=?').pluck();
  const userNameOf = db.prepare('SELECT name FROM users WHERE id=?').pluck();
  const exists = {
    note: id => mapped('note', id) !== undefined,
    task: id => {
      const crm = mapped('task', id);
      return crm !== undefined && !!aliveTask.get(crm);
    },
  };
  const dealOf = src => {
    const id = mapped('deal', src);
    return id === undefined ? null : (aliveDeal.get(id) ?? null);
  };
  // skipped — сколько записей этого вида перенос пропустил законно (skippedCount из loadPipeline): сверяется amo - skipped
  const row = (what, amo, crm, kind = null) => {
    const skipped = Number(kind ? (skippedCount[kind] ?? 0) : 0);
    return { what, amo, crm, skipped, ok: amo - skipped === crm };
  };

  const rows = [];
  rows.push(row('Сделки', leads.length, leads.filter(l => dealOf(l.id)).length));
  for (const [kind, list, label] of [
    ['contact', read('contacts', []), 'Контакты'],
    ['company', read('companies', []), 'Компании'],
  ]) {
    const ids = list.map(x => aliveOther[kind].get(mapped(kind, x.id))).filter(id => id !== undefined);
    rows.push(row(label, list.length, ids.length));
    // склеенные записи ОМА делят карточку: карточек CRM за ними не больше, чем записей ОМА
    const distinct = new Set(ids).size;
    rows.push({
      what: `${label}: карточек CRM после склейки`,
      amo: list.length,
      crm: distinct,
      ok: distinct <= list.length,
    });
  }
  const all = Object.values(notes).flat();
  const plain = all.filter(n => n?.note_type !== 'attachment' && /^\d+$/.test(String(n.id)));
  const attach = all.filter(n => n?.note_type === 'attachment' && /^\d+$/.test(String(n.id)));
  rows.push(
    row(
      pipeline.source ? 'Примечания, звонки и письма' : 'Примечания и звонки',
      plain.length,
      plain.filter(n => exists.note(n.id)).length,
      'note',
    ),
  );
  rows.push(row('Вложения', attach.length, attach.filter(n => exists.note(n.id)).length, 'file'));
  rows.push(row('Задачи', tasks.length, tasks.filter(t => exists.task(t.id)).length, 'task'));
  rows.push(
    row(
      'История этапов (сделок с историей)',
      leads.length,
      leads.filter(l => {
        const d = dealOf(l.id);
        return d && hasHistory.get(d.id);
      }).length,
    ),
  );

  // этапы: этап ОМА → этап CRM по карте; неизвестный этап ОМА (например «Неразобранное») переносит сделку на первый этап
  const statuses = pipeline._embedded?.statuses ?? [];
  const stageOf = status => {
    const id = mapped('stage', `${pipeline.id ?? pipelineId}:${status}`);
    return id === undefined ? null : id;
  };
  const mappedStages = statuses.map(s => stageOf(s.id)).filter(id => id !== null);
  const firstStage = mappedStages.length ? Math.min(...mappedStages) : null;
  const expectedStage = status => stageOf(status) ?? firstStage;
  const stageName = id => (id == null ? '' : (stageNameOf.get(id) ?? ''));
  for (const s of statuses) {
    const crmStage = stageOf(s.id);
    if (crmStage === null) continue;
    const mine = leads.filter(l => expectedStage(l.status_id) === crmStage);
    rows.push(row(`Этап «${s.name}»`, mine.length, mine.filter(l => dealOf(l.id)?.stage_id === crmStage).length));
  }

  // выборка поле в поле
  const types = new Map((customFields.leads ?? []).map(f => [String(f.id), TYPE_MAP[f.type] ?? 'text']));
  const sample = [];
  const first = [...leads].sort((a, b) => Number(a.id) - Number(b.id)).slice(0, SAMPLE);
  const valueOf = db.prepare('SELECT value FROM custom_field_values WHERE field_id=? AND entity_id=?').pluck();
  const userName = id => (id == null ? '' : (userNameOf.get(id) ?? ''));
  const add = (dealSrcId, field, amo, crm, ok = same(amo, crm)) => sample.push({ dealSrcId, field, amo, crm, ok });
  for (const l of first) {
    const src = String(l.id);
    const d = dealOf(src);
    if (!d) {
      add(src, 'сделка', 'есть в ' + (pipeline.source || 'ОМА'), 'нет в CRM', false);
      continue;
    }
    if (l.remoteId) add(src, 'Источник', cut(l.source, 255), d.source);
    add(src, 'name', cut(l.name || `Сделка ${l.id}`, 255), d.name);
    add(src, 'price', Math.trunc(Number(l.price) || 0), d.price, Math.trunc(Number(l.price) || 0) === d.price);
    const want = expectedStage(l.status_id);
    const amoStage = statuses.find(s => s.id === l.status_id)?.name ?? '';
    add(src, 'stage', amoStage, stageName(d.stage_id), want !== null && want === d.stage_id);
    const amoUser =
      l.responsible_user_id == null ? '' : (amoUsers.get(String(l.responsible_user_id)) ?? `#${l.responsible_user_id}`);
    const crmUser = mapped('user', l.responsible_user_id);
    // сотрудник без выбора: ответственным стал владелец переезда, его в выгрузке нет, проверяем только что ответственный есть
    add(
      src,
      'responsible',
      amoUser,
      userName(d.owner_id),
      crmUser === undefined ? d.owner_id != null : crmUser === d.owner_id,
    );
    for (const f of l.custom_fields_values ?? []) {
      const crmField = mapped('field', f.field_id);
      if (crmField === undefined) continue;
      const amo = cut(fieldValue(f, types.get(String(f.field_id)) ?? 'text'), 2000);
      if (!amo) continue;
      const name = f.field_name || (customFields.leads ?? []).find(x => x.id === f.field_id)?.name || `#${f.field_id}`;
      add(src, name, amo, valueOf.get(crmField, d.id) ?? '');
    }
  }
  return { rows, sample };
}
