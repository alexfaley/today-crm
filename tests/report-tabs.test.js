// Права: вкладки отчёта на сервере (server/report-tabs.js) — списки ключей сверяются с исходником
// вкладок в src/Reports.jsx: что читает компонент, то вкладка и получает.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMMON_KEYS, REPORT_TABS, TAB_KEYS, drillTab, pickTab } from '../server/report-tabs.js';

const source = readFileSync(new URL('../src/Reports.jsx', import.meta.url), 'utf8');
// тело функции компонента: от объявления до следующего объявления функции
const bodyOf = name => {
  const start = source.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `в src/Reports.jsx нет function ${name}(`);
  const end = source.indexOf('\nfunction ', start + 1);
  return source.slice(start, end < 0 ? undefined : end);
};
const COMPONENTS = {
  ceo: ['CeoTab'],
  rop: ['RopTab', 'SourcesBlock', 'StageTimesBlock', 'CohortBlock', 'Reaction', 'ReasonDeals'],
  control: ['ControlTab'],
};

test('ключи вкладки покрывают всё, что читает её компонент', () => {
  assert.deepEqual(Object.keys(TAB_KEYS).sort(), [...REPORT_TABS].sort());
  for (const tab of REPORT_TABS) {
    const read = new Set();
    for (const name of COMPONENTS[tab])
      for (const m of bodyOf(name).matchAll(/\bdata\??\.([A-Za-z_]\w*)/g)) read.add(m[1]);
    assert.ok(read.size > 0, `вкладка ${tab}: компонент не читает data`);
    const missing = [...read].filter(key => !TAB_KEYS[tab].includes(key) && !COMMON_KEYS.includes(key));
    assert.deepEqual(missing, [], `вкладка ${tab}: ключи, которых нет в TAB_KEYS.${tab}`);
  }
});

test('pickTab: null — тот же объект; ceo — только ключи ceo и общие', () => {
  const body = {
    period: { from: '2026-11-01' },
    settings: {},
    pipeline_names: {},
    scope: 'all',
    ceo: { cards: [] },
    by_month: [],
    funnel: [],
    managers: [],
    control: [],
    control_people: [],
    roles: {},
  };
  assert.equal(pickTab(body, null), body);
  assert.deepEqual(Object.keys(pickTab(body, 'ceo')).sort(), [
    'by_month',
    'ceo',
    'period',
    'pipeline_names',
    'scope',
    'settings',
  ]);
  const control = pickTab(body, 'control');
  assert.ok('control_people' in control && 'control' in control);
  for (const key of ['ceo', 'funnel', 'managers', 'by_month', 'roles']) assert.ok(!(key in control), key);
  // ключей, которых нет в ответе, вкладка не добавляет
  assert.ok(!('rows_token' in control));
});

test('drillTab: ctl.* — «Контроль менеджера», остальное — другие вкладки', () => {
  assert.equal(drillTab('ctl.5.overdue'), 'control');
  assert.equal(drillTab('m.all.leads'), 'other');
  assert.equal(drillTab('funnel.now.3'), 'other');
  assert.equal(drillTab('xctl.1'), 'other');
});
