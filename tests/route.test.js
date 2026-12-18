import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRoute, pathForDeal, pathForEntity, pathForView } from '../src/route.js';

test('адреса, которыми делятся, открывают карточки и разделы', () => {
  const parsed = [
    [['/deals/42'], { kind: 'deal', id: 42 }],
    [['/contacts/7/'], { kind: 'entity', entityKind: 'contact', id: 7 }],
    [['/companies/8'], { kind: 'entity', entityKind: 'company', id: 8 }],
    [['/deals?ignored', '?pipeline=3'], { kind: 'unknown' }],
    [['/deals', '?pipeline=3'], { kind: 'view', view: 'deals', pipelineId: 3 }],
    [['/deals/all'], { kind: 'allDeals' }],
    [['/tasks'], { kind: 'view', view: 'tasks' }],
  ];
  for (const [args, route] of parsed) assert.deepEqual(parseRoute(...args), route, args.join(' '));

  const built = [
    [pathForDeal(42), '/deals/42'],
    [pathForEntity('contact', 7), '/contacts/7'],
    [pathForView('settings'), '/settings'],
  ];
  for (const [path, expected] of built) assert.equal(path, expected);
});

test('у страницы поиска свой адрес', () => {
  assert.deepEqual(parseRoute('/search', '?q=%D0%B8%D0%B2'), { kind: 'view', view: 'search' });
  assert.equal(pathForView('search'), '/search');
});
