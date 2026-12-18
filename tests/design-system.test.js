// Сторож токенов. Цвета, размеры шрифта,
// начертания, скругления, отступы и межстрочный интервал в стилях берутся только из src/tokens.css через var(--…).
// Нужно новое значение — сначала токен в tokens.css (с согласия владельца), потом ссылка на него.
// Вне сторожа: ширины и высоты блоков, толщина рамок и обводок, длительности анимаций — у них токенов нет.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return name.endsWith('.css') && name !== 'tokens.css' ? [path] : [];
  });

const NAMED = /\b(white|black|red|green|blue|gray|grey|silver|orange|yellow|purple|pink|brown)\b/;
const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(rgb|rgba|hsl|hsla)\(/i;
const LENGTH = /(?<![\w-])-?\d*\.?\d+(px|em|rem|pt)\b/;
const noVars = value => value.replace(/var\(--[\w-]+\)/g, '');

// свойство → проверка значения; true — значение по токенам
const RULES = [
  [
    /^(color|background|background-color|border-color|outline-color|fill|stroke|accent-color|caret-color|text-decoration-color)$/,
    v => !RAW_COLOR.test(v) && !NAMED.test(v),
  ],
  [
    /^(border|border-(top|right|bottom|left)|outline|box-shadow|mask|-webkit-mask)$/,
    v => !RAW_COLOR.test(v) && !NAMED.test(noVars(v)),
  ],
  [/^font-size$/, v => /^(var\(--fs-[\w-]+\)|0|inherit)$/.test(v)],
  [/^font-weight$/, v => /^(400|700|inherit)$/.test(v)],
  [
    /^border(-(top|bottom)-(left|right))?-radius$/,
    v => v.split(/\s+/).every(p => /^(0|var\(--radius(-round)?\))$/.test(p)),
  ],
  [
    /^(padding|margin|gap|row-gap|column-gap)(-(top|right|bottom|left|inline|block)(-(start|end))?)?$/,
    v => !LENGTH.test(noVars(v)),
  ],
  [/^line-height$/, v => /^(var\(--(lh|lh-tight|control-h|control-h-sm|row-h)\)|0|1|inherit)$/.test(v)],
];

// [файл, свойство: значение, почему можно] — как в tests/list-limits.test.js; новая строка здесь только с согласия владельца
const ALLOWED = [
  ['src/ui.css', 'margin-left: -1px', 'группа кнопок: соседние рамки 1 px накладываются, это толщина рамки, не отступ'],
];

test('стили берут цвета, шрифты, скругления и отступы только из токенов', () => {
  const bad = [];
  for (const file of walk(join(root, 'src'))) {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, ' '));
    // @font-face описывает файл шрифта (Geist Medium — 500), это не оформление
    const text = css.replace(/@font-face\s*{[^}]*}/g, m => m.replace(/[^\n]/g, ' '));
    text.split('\n').forEach((line, index) => {
      const match = /^\s*([a-z-]+)\s*:\s*(.+?)\s*;?\s*$/.exec(line);
      if (!match) return;
      const [, prop, value] = match;
      const rule = RULES.find(([re]) => re.test(prop));
      const name = relative(root, file);
      if (ALLOWED.some(([f, decl]) => f === name && decl === `${prop}: ${value}`)) return;
      if (rule && !rule[1](value.replace(/\s*!important$/, ''))) bad.push(`${name}:${index + 1}  ${prop}: ${value}`);
    });
  }
  assert.deepEqual(bad, [], 'значения мимо токенов (src/tokens.css):\n' + bad.join('\n'));
});

const COLOR_DATA = [
  ['src/PipelineDesigner.jsx', 'палитра для новых этапов: цвет этапа хранится в базе'],
  ['src/Modal.jsx', 'цвет нового этапа по умолчанию: уходит в базу'],
  ['src/color-palette.js', 'палитра цветов этапов и тегов: цвет хранится в базе у этапа и тега'],
];
const walkCode = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walkCode(path);
    return /\.(js|jsx)$/.test(name) ? [path] : [];
  });

test('компоненты берут цвета только из токенов', () => {
  const bad = [];
  for (const file of walkCode(join(root, 'src'))) {
    const name = relative(root, file);
    if (COLOR_DATA.some(([f]) => f === name)) continue;
    // словари переводов — текст, «#ADD TAGS» не цвет
    if (name.startsWith('src/i18n/')) continue;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, index) => {
        if (/['"`(,\s]#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(line))
          bad.push(`${name}:${index + 1}  ${line.trim()}`);
      });
  }
  assert.deepEqual(bad, [], 'цвета мимо токенов в компонентах:\n' + bad.join('\n'));
});
