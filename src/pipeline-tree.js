// Меню воронок с группами: чистые функции без React и сети.
// Порядок — по sort_order, как на сервере (server/pipeline-order.js): при равенстве группа раньше воронки.
// MenuItem: { type: 'pipeline', pipeline } | { type: 'group', group, pipelines: [рабочие воронки группы] }

const byOrder = (a, b) => a.sort_order - b.sort_order || a.id - b.id;

export function buildMenu(pipelines, pipelineGroups = [], { canEditPipelines = false } = {}) {
  const groupIds = new Set(pipelineGroups.map(g => g.id));
  const active = pipelines.filter(p => !p.archived_at);
  const top = [
    ...pipelineGroups.map(group => ({
      key: group.sort_order,
      kind: 0,
      id: group.id,
      item: { type: 'group', group, pipelines: active.filter(p => p.group_id === group.id).sort(byOrder) },
    })),
    ...active
      .filter(p => p.group_id == null || !groupIds.has(p.group_id))
      .map(pipeline => ({ key: pipeline.sort_order, kind: 1, id: pipeline.id, item: { type: 'pipeline', pipeline } })),
  ].sort((a, b) => a.key - b.key || a.kind - b.kind || a.id - b.id);
  return {
    items: top.map(x => x.item).filter(item => item.type === 'pipeline' || canEditPipelines || item.pipelines.length),
    archived: pipelines.filter(p => p.archived_at).sort(byOrder),
  };
}

export const toOrderItems = items =>
  items.map(item =>
    item.type === 'group'
      ? { group: item.group.id, pipelines: item.pipelines.map(p => p.id) }
      : { pipeline: item.pipeline.id },
  );

export const sameOrder = (a, b) => JSON.stringify(toOrderItems(a)) === JSON.stringify(toOrderItems(b));

// index — место в целевом списке, как он виден до броска (перетаскиваемая ещё на старом месте)
export function movePipeline(items, pipelineId, { groupId = null, index }) {
  let moved = null,
    from = null;
  const stripped = items
    .map((item, i) => {
      if (item.type === 'pipeline') {
        if (item.pipeline.id !== pipelineId) return item;
        moved = item.pipeline;
        from = { groupId: null, index: i };
        return null;
      }
      const at = item.pipelines.findIndex(p => p.id === pipelineId);
      if (at < 0) return item;
      moved = item.pipelines[at];
      from = { groupId: item.group.id, index: at };
      return { ...item, pipelines: item.pipelines.filter(p => p.id !== pipelineId) };
    })
    .filter(Boolean);
  if (!moved) return items;
  const shift = from.groupId === groupId && from.index < index ? 1 : 0;
  const at = Math.max(0, index - shift);
  if (groupId == null) {
    const next = [...stripped];
    next.splice(Math.min(at, next.length), 0, { type: 'pipeline', pipeline: moved });
    return next;
  }
  return stripped.map(item => {
    if (item.type !== 'group' || item.group.id !== groupId) return item;
    const list = [...item.pipelines];
    list.splice(Math.min(at, list.length), 0, moved);
    return { ...item, pipelines: list };
  });
}

export function moveGroup(items, groupId, index) {
  const from = items.findIndex(item => item.type === 'group' && item.group.id === groupId);
  if (from < 0) return items;
  const next = items.filter((_, i) => i !== from);
  next.splice(Math.min(Math.max(0, from < index ? index - 1 : index), next.length), 0, items[from]);
  return next;
}

// выбор воронки в шапке и на телефоне: разделы подряд, архивная текущая — последней;
// withArchived — все архивные в конце (выбор в настройках воронки, как до групп)
export function pickerSections(
  pipelines,
  pipelineGroups = [],
  currentId = null,
  { withArchived = false, favorites = [] } = {},
) {
  const { items, archived } = buildMenu(pipelines, pipelineGroups);
  const sections = [];
  const starred = favoriteList(pipelines, favorites);
  if (starred.length) sections.push({ group: null, favorites: true, pipelines: starred });
  for (const item of items) {
    if (item.type === 'group') sections.push({ group: item.group, pipelines: item.pipelines });
    else if (sections.at(-1) && !sections.at(-1).group && !sections.at(-1).favorites)
      sections.at(-1).pipelines.push(item.pipeline);
    else sections.push({ group: null, pipelines: [item.pipeline] });
  }
  const tail = withArchived ? archived : archived.filter(p => p.id === currentId);
  if (tail.length) sections.push({ group: null, pipelines: tail });
  return sections;
}

// место броска по соседу (ключ строки-цели: 'p:<воронка>', 'g:<группа>', 'inbox' — конец списка, 'empty' — пустая
// группа) в списке groupId (null — общий): номер считается заново на свежем списке, когда ход повторяют. -1 — соседа нет
export function anchorIndex(items, groupId, key) {
  const list =
    groupId == null ? items : items.find(item => item.type === 'group' && item.group.id === groupId)?.pipelines;
  if (!list) return -1;
  if (key === 'inbox') return list.length;
  if (key === 'empty') return 0;
  const [kind, raw] = key.split(':'),
    id = Number(raw);
  return list.findIndex(item =>
    groupId != null
      ? kind === 'p' && item.id === id
      : kind === 'g'
        ? item.type === 'group' && item.group.id === id
        : item.type === 'pipeline' && item.pipeline.id === id,
  );
}

// избранные воронки сотрудника: рабочие, в его порядке; архивные и удалённые не показываются
export function favoriteList(pipelines, favoriteIds = []) {
  const byId = new Map(pipelines.filter(p => !p.archived_at).map(p => [p.id, p]));
  return favoriteIds.map(id => byId.get(id)).filter(Boolean);
}

// переставить номер в списке: index — место, как список виден до броска
export function moveId(ids, id, index) {
  const from = ids.indexOf(id);
  if (from < 0) return ids;
  const next = ids.filter(x => x !== id);
  next.splice(Math.min(Math.max(0, from < index ? index - 1 : index), next.length), 0, id);
  return next;
}

// выбор воронок в «Отчётах»: избранное сверху, дальше воронки
// и группы в порядке меню, архив — последним разделом. order — все воронки подряд в этом порядке, без повторов.
// Раздел: { key, kind: 'favorites' | 'pipelines' | 'group' | 'archive', group?, pipelines }
export function reportPickSections(pipelines, pipelineGroups = [], favorites = []) {
  const { items, archived } = buildMenu(pipelines, pipelineGroups);
  const sections = [];
  const starred = favoriteList(pipelines, favorites);
  if (starred.length) sections.push({ key: 'favorites', kind: 'favorites', pipelines: starred });
  for (const item of items) {
    if (item.type === 'group') {
      if (item.pipelines.length)
        sections.push({ key: 'g' + item.group.id, kind: 'group', group: item.group, pipelines: item.pipelines });
    } else if (sections.at(-1)?.kind === 'pipelines') sections.at(-1).pipelines.push(item.pipeline);
    else sections.push({ key: 'p' + sections.length, kind: 'pipelines', pipelines: [item.pipeline] });
  }
  if (archived.length) sections.push({ key: 'archive', kind: 'archive', pipelines: archived });
  const seen = new Set(),
    order = [];
  for (const s of sections)
    for (const p of s.pipelines)
      if (!seen.has(p.id)) {
        seen.add(p.id);
        order.push(p);
      }
  // воронка вне меню (группа не пришла) не теряется
  for (const p of pipelines) if (!seen.has(p.id)) order.push(p);
  return { sections, order };
}
