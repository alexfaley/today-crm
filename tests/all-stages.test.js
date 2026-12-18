// Этапы для фильтра «Все сделки» (src/all-stages.js): запись в воронки и этапы стирает запомненное, прочие — нет.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { forgetStagesOnWrite, STAGE_WRITES } = await import('../src/all-stages.js');

test('этапы «Все сделки» забываются после правки воронок, порядка, этапов и возврата удалённого', () => {
  assert.equal(typeof forgetStagesOnWrite, 'function');
  for (const path of [
    '/pipelines',
    '/pipelines/5',
    '/pipelines/5/stage-order',
    '/pipeline-order',
    '/stages',
    '/stages/9?move_to=3',
    '/undo/abc',
  ])
    assert.ok(STAGE_WRITES.test(path), path);
  for (const path of ['/leads/1', '/pipeline-groups/2', '/pipeline-favorites', '/stagesx', '/deals/5/stage'])
    assert.ok(!STAGE_WRITES.test(path), path);
});
