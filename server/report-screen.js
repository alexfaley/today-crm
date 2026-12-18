// today CRM: отчёт для экрана частями. Отчёт
// по всем воронкам на большой базе — 18 МБ: 40 000 брошенных сделок, 21 000 строк «Контроля», сделки каждой
// причины отказа; экран показывал из этого сотню строк. Теперь экран получает первую порцию каждого списка (с запасом
// на любой экран), общее число и счётчики фильтров «Контроля», а дальше берёт страницы с сервера по номеру ответа
// (rows_token) — из снимка, сделанного вместе с отчётом: страницы согласованы с цифрами на экране, как раньше, когда
// весь список приходил разом. API v4 и MCP получают отчёт целиком (computeReport), это только для экрана.
// Проверка — tests/report-screen.test.js.
import { LIST_TABS } from './report-tabs.js';

// первая порция и страница: 200 строк перекрывают и высокий экран; следующую экран просит заранее, пока листают
export const SCREEN_PAGE = 200;

// фильтры «Контроля»: без задачи после касания, просрочено, оба (любая проблема)
const CONTROL_MODES = {
  no_task: c => !!c.no_task,
  overdue: c => c.overdue_count > 0,
  both: c => !!c.no_task || c.overdue_count > 0,
};

// строки списка → байты JSON каждой строки подряд и границы строк: страница собирается без разбора JSON
function pack(rows) {
  const encoder = new TextEncoder(),
    parts = rows.map(row => encoder.encode(JSON.stringify(row))),
    offsets = new Int32Array(parts.length + 1);
  let size = 0;
  parts.forEach((part, i) => {
    offsets[i] = size;
    size += part.length;
  });
  offsets[parts.length] = size;
  const bytes = new Uint8Array(size);
  parts.forEach((part, i) => bytes.set(part, offsets[i]));
  return { bytes, offsets };
}

// этапы списка для чипов: по порядку этапа, у каждого — сколько строк
const stagesOf = list => {
  const stages = new Map();
  for (const c of list) {
    if (!stages.has(c.stage_id))
      stages.set(c.stage_id, { id: c.stage_id, name: c.stage, order: c.stage_order, count: 0 });
    stages.get(c.stage_id).count++;
  }
  return [...stages.values()].sort((a, b) => a.order - b.order);
};

// отчёт computeReport (целиком или ключи одной вкладки) → { payload: байты JSON для экрана, lists: полные списки для
// страниц (передаются из потока без копирования — transfer) }
export function screenReport(result, token) {
  const control = result.control || [];
  const lists = {
    abandoned: pack(result.abandoned || []),
    control: {
      ...pack(control),
      no_task: Uint8Array.from(control, c => (c.no_task ? 1 : 0)),
      overdue: Uint8Array.from(control, c => (c.overdue_count > 0 ? 1 : 0)),
      stage: Int32Array.from(control, c => c.stage_id ?? 0),
    },
    reasons: Object.fromEntries((result.lost_reasons?.items || []).map(x => [x.reason, pack(x.deals || [])])),
  };
  // отчёт одной вкладки (server/report-tabs.js) несёт только свои списки: чужих ключей экран не получает
  const payload = { ...result, rows_token: token };
  if ('abandoned' in result)
    Object.assign(payload, {
      abandoned: (result.abandoned || []).slice(0, SCREEN_PAGE),
      abandoned_total: (result.abandoned || []).length,
    });
  if ('control' in result)
    Object.assign(payload, {
      control: control.slice(0, SCREEN_PAGE),
      control_facets: Object.fromEntries(
        Object.entries(CONTROL_MODES).map(([mode, keep]) => {
          const list = control.filter(keep);
          return [mode, { total: list.length, stages: stagesOf(list) }];
        }),
      ),
    });
  if (result.lost_reasons)
    payload.lost_reasons = {
      ...result.lost_reasons,
      items: result.lost_reasons.items.map(x => ({
        ...x,
        deals: (x.deals || []).slice(0, SCREEN_PAGE),
        deals_total: (x.deals || []).length,
      })),
    };
  return { payload: new TextEncoder().encode(JSON.stringify(payload)), lists };
}

// буферы списков — для передачи из потока без копирования
export const listBuffers = lists => [
  lists.abandoned.bytes.buffer,
  lists.abandoned.offsets.buffer,
  ...['bytes', 'offsets', 'no_task', 'overdue', 'stage'].map(k => lists.control[k].buffer),
  ...Object.values(lists.reasons).flatMap(r => [r.bytes.buffer, r.offsets.buffer]),
];

// снимки списков в памяти основного потока: свой у каждого ответа отчёта, видит только его сотрудник. Живут
// TTL_MS и занимают не больше MAX_BYTES (32 МБ) вместе — старые уходят первыми; ушедший снимок — 410, экран
// перезапрашивает отчёт
const TTL_MS = 15 * 60 * 1000,
  MAX_BYTES = 32 * 1024 * 1024; // худший случай на тестовом сервере: контейнер 480 МБ из 512
const sizeOf = lists =>
  lists.abandoned.bytes.length +
  lists.control.bytes.length +
  Object.values(lists.reasons).reduce((n, r) => n + r.bytes.length, 0);

export function rowsStore({ now = () => Date.now() } = {}) {
  const snapshots = new Map();
  let bytes = 0,
    newest = null;
  const drop = token => {
    bytes -= snapshots.get(token).size;
    snapshots.delete(token);
  };
  const sweep = () => {
    // самый свежий снимок не вытесняется размером, даже если он один больше предела: иначе экран перезапрашивал бы
    // отчёт без конца
    for (const [token, s] of snapshots)
      if (now() - s.at > TTL_MS || (bytes > MAX_BYTES && token !== newest)) drop(token);
  };
  return {
    stats: () => ({ snapshots: snapshots.size, bytes }),
    // tab — вкладка ответа (null — весь отчёт): страницы чужой вкладки снимок не отдаёт
    remember(token, userId, lists, tab = null) {
      const size = sizeOf(lists);
      snapshots.set(token, { userId, lists, tab, size, at: now() });
      bytes += size;
      newest = token;
      sweep();
    },
    // { list: 'abandoned' | 'control' | 'reason', reason, mode, stage, offset, limit } → байты {"items":[…],"total":N}
    page(token, userId, { list, reason, mode = 'both', stage, offset = 0, limit = SCREEN_PAGE }) {
      sweep();
      const s = snapshots.get(token);
      if (!s || s.userId !== userId || (s.tab != null && LIST_TABS[list] !== s.tab)) return null;
      const rows =
        list === 'control' ? s.lists.control : list === 'reason' ? s.lists.reasons[reason] : s.lists.abandoned;
      if (!rows || (list === 'control' && !CONTROL_MODES[mode])) return null;
      const count = rows.offsets.length - 1;
      // номера строк под фильтром «Контроля» и этапом — по маленьким столбцам, без разбора строк
      let index = null;
      if (list === 'control') {
        index = [];
        const stageId = stage ? Number(stage) : 0;
        for (let i = 0; i < count; i++) {
          const hit =
            mode === 'no_task'
              ? rows.no_task[i]
              : mode === 'overdue'
                ? rows.overdue[i]
                : rows.no_task[i] || rows.overdue[i];
          if (hit && (!stageId || rows.stage[i] === stageId)) index.push(i);
        }
      }
      const total = index ? index.length : count,
        from = Math.max(0, Math.min(total, Number(offset) || 0)),
        to = Math.min(total, from + Math.max(1, Math.min(1000, Number(limit) || SCREEN_PAGE)));
      const parts = [Buffer.from('{"items":[')];
      for (let k = from; k < to; k++) {
        const i = index ? index[k] : k;
        if (k > from) parts.push(Buffer.from(','));
        parts.push(
          Buffer.from(
            rows.bytes.buffer,
            rows.bytes.byteOffset + rows.offsets[i],
            rows.offsets[i + 1] - rows.offsets[i],
          ),
        );
      }
      parts.push(Buffer.from(`],"total":${total}}`));
      return Buffer.concat(parts);
    },
  };
}

// снимки экранов отчёта — один на процесс (маршруты /api/reports и /api/report-rows, замеры нагрузки)
export const reportRows = rowsStore();
