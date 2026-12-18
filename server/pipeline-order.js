// Сквозной порядок воронок и групп.
// pipelines.sort_order — место воронки в меню сверху вниз, как если бы все группы были раскрыты; воронки группы подряд.
// pipeline_groups.sort_order — место плашки в том же счёте: номер её первой воронки, у пустой группы — свой номер.
// Архивные воронки — после всех рабочих, свою группу помнят (group_id) и после возврата встают в её конец.

const byOrder = (a, b) => a.sort_order - b.sort_order || a.id - b.id;

function write(db, top, members, archived) {
  const setPipeline = db.prepare('UPDATE pipelines SET sort_order=?, group_id=? WHERE id=?'),
    setPipelineOrder = db.prepare('UPDATE pipelines SET sort_order=? WHERE id=?'),
    setGroup = db.prepare('UPDATE pipeline_groups SET sort_order=? WHERE id=?');
  let n = 0;
  for (const item of top) {
    if (item.group == null) {
      setPipeline.run(n++, null, item.pipeline);
      continue;
    }
    setGroup.run(n, item.group);
    const list = members(item.group);
    if (!list.length) n++;
    for (const id of list) setPipeline.run(n++, item.group, id);
  }
  for (const id of archived) setPipelineOrder.run(n++, id);
}

function load(db) {
  const all = db.prepare('SELECT id,sort_order,group_id,archived_at FROM pipelines').all(),
    groups = db.prepare('SELECT id,sort_order FROM pipeline_groups').all();
  const groupIds = new Set(groups.map(g => g.id));
  return {
    active: all.filter(p => !p.archived_at),
    archived: all.filter(p => p.archived_at).sort(byOrder),
    groups,
    groupIds,
  };
}

// пересчитать номера по текущим sort_order и group_id: после новой воронки, группы, архива, удаления группы
export function renumber(db) {
  db.transaction(() => {
    const { active, archived, groups, groupIds } = load(db);
    const top = [
      ...groups.map(g => ({ key: g.sort_order, kind: 0, id: g.id, group: g.id })),
      ...active
        .filter(p => p.group_id == null || !groupIds.has(p.group_id))
        .map(p => ({ key: p.sort_order, kind: 1, id: p.id, pipeline: p.id })),
    ].sort((a, b) => a.key - b.key || a.kind - b.kind || a.id - b.id);
    const members = groupId =>
      active
        .filter(p => p.group_id === groupId)
        .sort(byOrder)
        .map(p => p.id);
    write(
      db,
      top,
      members,
      archived.map(p => p.id),
    );
  })();
}

// весь порядок из меню: [{pipeline: id} | {group: id, pipelines: [id…]}]; null — записано, иначе {status, error}:
// 400 — не тот вид запроса, 409 — список не совпал с базой (второй администратор добавил воронку): меню перечитывает
export function applyOrder(db, items) {
  const error = { status: 400, error: 'Укажите все рабочие воронки и группы без повторов' };
  if (!Array.isArray(items)) return error;
  const { active, archived, groups } = load(db);
  const seenPipelines = [],
    seenGroups = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') return error;
    if (item.group != null) {
      if (!Number.isInteger(item.group) || !Array.isArray(item.pipelines)) return error;
      seenGroups.push(item.group);
      seenPipelines.push(...item.pipelines);
    } else if (Number.isInteger(item.pipeline)) seenPipelines.push(item.pipeline);
    else return error;
  }
  const same = (seen, actual) =>
    seen.length === actual.length && new Set(seen).size === seen.length && seen.every(id => actual.includes(id));
  if (
    !same(
      seenPipelines,
      active.map(p => p.id),
    ) ||
    !same(
      seenGroups,
      groups.map(g => g.id),
    )
  )
    return { status: 409, error: 'Список воронок изменился: меню обновлено, перетащите ещё раз' };
  const lists = new Map(items.filter(item => item.group != null).map(item => [item.group, item.pipelines]));
  db.transaction(() =>
    write(
      db,
      items,
      id => lists.get(id),
      archived.map(p => p.id),
    ),
  )();
  return null;
}
