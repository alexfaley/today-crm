// Лицензия today CRM: полный текст AGPL-3.0 без правок, NOTICE с условиями пункта 7, CLA, поле license в package.json
// и package-lock.json; лицензии всех пакетов npm, замороженных копий в vendor/ и шрифтов совместимы с AGPL.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const read = file => readFileSync(file, 'utf8');
// agpl-3.0.txt с gnu.org, сверен со списком SPDX слово в слово, кроме http/https в ссылках
const AGPL_SHA256 = '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0';

// разрешительные лицензии, совместимые с AGPL-3.0; CC-BY-4.0 — только данные инструментов сборки (caniuse-lite)
const COMPATIBLE = new Set([
  'MIT',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'Unlicense',
  'Python-2.0',
  'MPL-2.0',
  'LGPL-3.0-or-later',
]);
const DEV_ONLY = new Set(['CC-BY-4.0']);

// выражение SPDX: «A OR B» — годится любой вариант, «A AND B» — нужны все; скобки снаружи снимаются
function compatible(expression, allowed) {
  const plain = expression.replace(/^\((.*)\)$/, '$1').trim();
  if (plain.includes(' OR ')) return plain.split(' OR ').some(part => compatible(part, allowed));
  if (plain.includes(' AND ')) return plain.split(' AND ').every(part => compatible(part, allowed));
  return allowed.has(plain);
}

test('LICENSE — полный текст AGPL-3.0 без правок', () => {
  const text = readFileSync('LICENSE');
  assert.equal(createHash('sha256').update(text).digest('hex'), AGPL_SHA256);
  assert.match(text.toString('utf8'), /^\s+GNU AFFERO GENERAL PUBLIC LICENSE\n\s+Version 3, 19 November 2007/);
});

test('package.json и package-lock.json: AGPL-3.0-only', () => {
  assert.equal(JSON.parse(read('package.json')).license, 'AGPL-3.0-only');
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, 'AGPL-3.0-only');
});

test('NOTICE: правообладатель, условия 7(b)–7(f) на двух языках, строка авторства, благодарность OpenCRM', () => {
  const notice = read('NOTICE');
  assert.match(notice, /^today CRM\nCopyright \(C\) 2026 Pavel Ivanov\n/);
  for (const term of ['7(b)', '7(c)', '7(d)', '7(e)', '7(f)'])
    assert.equal(notice.split(term).length - 1, 2, `${term}: по разу в английском и в русском тексте`);
  assert.equal(notice.split('today CRM — разработка today agency, today-agency.ru').length - 1, 2);
  assert.match(notice, /AGPL-3\.0-only/);
  assert.match(notice, /https:\/\/github\.com\/nickerhov89\/opencrm/);
  assert.match(notice, /CLA\.md/);
});

test('CLA.md: лицензия правообладателю с правом перелицензировать, галочка в шаблоне запроса на слияние', () => {
  const cla = read('CLA.md');
  assert.match(cla, /Pavel Ivanov/);
  assert.match(cla, /Павлом Ивановым/);
  assert.match(cla, /closed commercial licenses/);
  assert.match(cla, /закрытые коммерческие лицензии/);
  assert.match(read('.github/pull_request_template.md'), /- \[ \] .*`CLA\.md`/);
  assert.match(read('CONTRIBUTING.md'), /\(CLA\.md\)/);
});

test('пакеты npm: каждая лицензия совместима с AGPL-3.0', () => {
  const { packages } = JSON.parse(read('package-lock.json'));
  const wrong = [];
  for (const [path, info] of Object.entries(packages)) {
    if (!path) continue;
    const dev = info.dev || info.devOptional;
    const allowed = dev ? new Set([...COMPATIBLE, ...DEV_ONLY]) : COMPATIBLE;
    if (!info.license || !compatible(info.license, allowed))
      wrong.push(`${path}: ${info.license || 'без лицензии'}${dev ? ' (сборка и тесты)' : ''}`);
  }
  assert.deepEqual(wrong, [], 'лицензия вне списка — вопрос правообладателю и юристу');
});

test('vendor/ и шрифты: тексты лицензий рядом с кодом и файлами', () => {
  for (const dir of readdirSync('vendor', { withFileTypes: true }).filter(d => d.isDirectory()))
    assert.ok(existsSync(`vendor/${dir.name}/LICENSE`), `vendor/${dir.name}/LICENSE`);
  const fonts = readdirSync('src/assets/fonts');
  for (const font of fonts.filter(f => f.endsWith('.woff2'))) {
    const family = font.split('-')[0];
    assert.ok(fonts.includes(`${family}-OFL.txt`), `${font}: рядом нужен ${family}-OFL.txt`);
    assert.match(read(`src/assets/fonts/${family}-OFL.txt`), /SIL OPEN FONT LICENSE/i);
  }
});
