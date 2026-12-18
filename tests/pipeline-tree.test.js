// Меню воронок с группами: сборка, перестановки, разделы выбора воронки
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMenu,
  toOrderItems,
  movePipeline,
  moveGroup,
  sameOrder,
  pickerSections,
  anchorIndex,
  favoriteList,
  moveId,
} from '../src/pipeline-tree.js';

const P = (id, sort_order, group_id = null, archived_at = null) => ({
  id,
  name: `В${id}`,
  sort_order,
  group_id,
  archived_at,
});
const pipelines = [P(1, 0), P(2, 1), P(3, 2, 10), P(4, 3, 10), P(5, 4), P(6, 6, 10, '2026-12-01')];
const groups = [
  { id: 10, name: 'CRG', sort_order: 2 },
  { id: 11, name: 'Пустая', sort_order: 5 },
];
const shape = items => items.map(i => (i.type === 'group' ? [i.group.id, i.pipelines.map(p => p.id)] : i.pipeline.id));

test('buildMenu: группы на своих местах, архив отдельно, пустая группа только у администратора', () => {
  const admin = buildMenu(pipelines, groups, { canEditPipelines: true });
  assert.deepEqual(shape(admin.items), [1, 2, [10, [3, 4]], 5, [11, []]]);
  assert.deepEqual(
    admin.archived.map(p => p.id),
    [6],
  );
  assert.deepEqual(shape(buildMenu(pipelines, groups, { canEditPipelines: false }).items), [1, 2, [10, [3, 4]], 5]);
});

test('toOrderItems — тело PUT /api/pipeline-order', () => {
  const { items } = buildMenu(pipelines, groups, { canEditPipelines: true });
  assert.deepEqual(toOrderItems(items), [
    { pipeline: 1 },
    { pipeline: 2 },
    { group: 10, pipelines: [3, 4] },
    { pipeline: 5 },
    { group: 11, pipelines: [] },
  ]);
});

test('movePipeline и moveGroup: в группу, из группы, на своё место, группа наверх', () => {
  const { items } = buildMenu(pipelines, groups, { canEditPipelines: true });
  assert.deepEqual(shape(movePipeline(items, 5, { groupId: 10, index: 0 })), [1, 2, [10, [5, 3, 4]], [11, []]]);
  assert.deepEqual(shape(movePipeline(items, 3, { groupId: null, index: 0 })), [3, 1, 2, [10, [4]], 5, [11, []]]);
  assert.deepEqual(shape(movePipeline(items, 4, { groupId: 11, index: 0 })), [1, 2, [10, [3]], 5, [11, [4]]]);
  assert.deepEqual(shape(movePipeline(items, 1, { groupId: null, index: 3 })), [2, [10, [3, 4]], 1, 5, [11, []]]);
  assert.equal(sameOrder(movePipeline(items, 1, { groupId: null, index: 0 }), items), true);
  assert.equal(sameOrder(movePipeline(items, 1, { groupId: null, index: 1 }), items), true);
  assert.equal(sameOrder(movePipeline(items, 3, { groupId: 10, index: 1 }), items), true);
  assert.equal(sameOrder(movePipeline(items, 3, { groupId: 10, index: 2 }), items), false);
  assert.deepEqual(shape(moveGroup(items, 10, 0)), [[10, [3, 4]], 1, 2, 5, [11, []]]);
  assert.deepEqual(shape(items), [1, 2, [10, [3, 4]], 5, [11, []]], 'исходный список не меняется');
});

test('pickerSections: подряд идущие без группы — одна секция, архивная текущая — последней', () => {
  const sections = pickerSections(pipelines, groups, 6).map(s => [s.group?.id ?? null, s.pipelines.map(p => p.id)]);
  assert.deepEqual(sections, [
    [null, [1, 2]],
    [10, [3, 4]],
    [null, [5]],
    [null, [6]],
  ]);
  assert.deepEqual(
    pickerSections(pipelines, [], 1).map(s => s.pipelines.map(p => p.id)),
    [[1, 2, 3, 4, 5]],
    'без групп — как раньше, одним списком',
  );
});

test('pickerSections с withArchived — архивные в конце (выбор в настройках воронки, как было до групп)', () => {
  const sections = pickerSections(pipelines, groups, 1, { withArchived: true });
  assert.deepEqual(
    sections.at(-1).pipelines.map(p => p.id),
    [6],
  );
});

test('anchorIndex — место броска по соседу, а не по номеру: переживает перестановки на сервере', () => {
  const { items } = buildMenu(pipelines, groups, { canEditPipelines: true });
  assert.equal(anchorIndex(items, null, 'g:10'), 2);
  assert.equal(anchorIndex(items, null, 'p:5'), 3);
  assert.equal(anchorIndex(items, 10, 'p:4'), 1);
  assert.equal(anchorIndex(items, null, 'inbox'), items.length);
  assert.equal(anchorIndex(items, 11, 'empty'), 0);
  assert.equal(anchorIndex(items, null, 'p:99'), -1);
  const shifted = movePipeline(items, 1, { groupId: 10, index: 0 });
  assert.equal(anchorIndex(shifted, null, 'g:10'), 1, 'соседа ищем в свежем списке');
});

test('избранное: рабочие воронки в порядке отметки, раздел сверху выбора, перестановка', () => {
  assert.deepEqual(
    favoriteList(pipelines, [5, 6, 3, 99]).map(p => p.id),
    [5, 3],
    'архивная и чужая не показываются',
  );
  const sections = pickerSections(pipelines, groups, 1, { favorites: [5, 3] });
  assert.equal(sections[0].favorites, true);
  assert.deepEqual(
    sections[0].pipelines.map(p => p.id),
    [5, 3],
  );
  assert.deepEqual(
    sections[1].pipelines.map(p => p.id),
    [1, 2],
    'дальше обычный список',
  );
  assert.equal(pickerSections(pipelines, groups, 1, { favorites: [6] })[0].favorites, undefined, 'пусто — раздела нет');
  assert.deepEqual(moveId([5, 3, 2], 2, 0), [2, 5, 3]);
  assert.deepEqual(moveId([5, 3, 2], 5, 3), [3, 2, 5]);
  assert.deepEqual(moveId([5, 3, 2], 5, 1), [5, 3, 2], 'на своё место');
});

test('reportPickSections: избранное, воронки и группы в порядке меню, архив последним; order без повторов', async () => {
  const { reportPickSections } = await import('../src/pipeline-tree.js');
  const { sections, order } = reportPickSections(pipelines, groups, [5, 6, 1]);
  assert.deepEqual(
    sections.map(s => [s.kind, s.pipelines.map(p => p.id)]),
    [
      ['favorites', [5, 1]],
      ['pipelines', [1, 2]],
      ['group', [3, 4]],
      ['pipelines', [5]],
      ['archive', [6]],
    ],
    'архивная из избранного не показывается, пустая группа пропущена',
  );
  assert.deepEqual(
    order.map(p => p.id),
    [5, 1, 2, 3, 4, 6],
  );
  const plain = reportPickSections(pipelines, groups);
  assert.equal(plain.sections[0].kind, 'pipelines', 'без избранного раздела «Избранное» нет');
  assert.equal(plain.order.length, pipelines.length, 'в order все воронки');
});
