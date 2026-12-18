#!/usr/bin/env node
// today CRM: второй проход локализации. Оборачивает в t() оставшиеся русские строки кода, кроме данных.
// Данные — строки, которые где-то сравниваются (=== !== case), проверяются (includes, startsWith, has…), служат ключами
// объектов или стоят в списках только из русских строк (типы задач и т. п.): в базе они по-русски, их переводят только
// при показе — t(значение). Файлы-справочники данных (task-types.js) не трогаем.
//   node scripts/i18n-wrap-rest.mjs --data      — показать найденные данные
//   node scripts/i18n-wrap-rest.mjs             — переписать src/*.jsx и src/*.js
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { parseSync, traverse } from '@babel/core';

const RU = /[А-Яа-яЁё]/;
const dir = new URL('../src/', import.meta.url).pathname;
const SKIP_FILES = new Set(['i18n.js', 'task-types.js']);
const files = readdirSync(dir)
  .filter(n => /\.(jsx?)$/.test(n) && !SKIP_FILES.has(n))
  .map(n => dir + n);
const CHECK_CALLS = new Set([
  'includes',
  'indexOf',
  'startsWith',
  'endsWith',
  'has',
  'get',
  'set',
  'delete',
  'split',
  'replace',
  'replaceAll',
  'match',
  'search',
  'test',
  'lastIndexOf',
]);
const NO_WRAP_CALLS = new Set([
  't',
  'tr',
  'tn',
  'RegExp',
  'log',
  'warn',
  'error',
  'info',
  'debug',
  'localeCompare',
  'getItem',
  'setItem',
  'querySelector',
]);
const quote = s => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
const parse = (code, file) =>
  parseSync(code, {
    filename: file,
    babelrc: false,
    configFile: false,
    sourceType: 'module',
    parserOpts: { plugins: ['jsx'] },
  });

// 1. данные
const DATA = new Set();
const lit = n => (n?.type === 'StringLiteral' && RU.test(n.value) ? n.value : null);
for (const file of files) {
  traverse(parse(readFileSync(file, 'utf8'), file), {
    BinaryExpression(p) {
      if (['===', '!==', '==', '!='].includes(p.node.operator))
        for (const side of [p.node.left, p.node.right]) if (lit(side)) DATA.add(side.value);
    },
    SwitchCase(p) {
      if (lit(p.node.test)) DATA.add(p.node.test.value);
    },
    CallExpression(p) {
      const c = p.node.callee;
      const name = c.property?.name || c.name;
      if (CHECK_CALLS.has(name)) for (const a of p.node.arguments) if (lit(a)) DATA.add(a.value);
    },
    ObjectProperty(p) {
      if (lit(p.node.key)) DATA.add(p.node.key.value);
    },
    ArrayExpression(p) {
      const els = p.node.elements;
      if (els.length > 1 && els.every(e => lit(e))) els.forEach(e => DATA.add(e.value));
    },
  });
}
if (process.argv.includes('--data')) {
  console.log([...DATA].sort().join('\n'));
  process.exit(0);
}

// 2. обёртка
let total = 0;
for (const file of files) {
  const code = readFileSync(file, 'utf8');
  const ast = parse(code, file);
  let shadow = false;
  traverse(ast, {
    Scope(p) {
      if (p.scope.bindings.t && p.scope.bindings.t.kind !== 'module') shadow = true;
    },
  });
  const T = /import \{[^}]*\bt as tr\b/.test(code)
    ? 'tr'
    : /import \{[^}]*\bt\b[^}]*\} from '\.\/i18n\.js'/.test(code)
      ? 't'
      : shadow
        ? 'tr'
        : 't';
  const edits = [];
  const blocked = p => {
    const parent = p.parentPath;
    if (parent.isImportDeclaration() || parent.isExportAllDeclaration() || parent.isExportNamedDeclaration())
      return true;
    if (parent.isObjectProperty() && p.key === 'key') return true;
    if (parent.isJSXAttribute()) return true;
    if (parent.isCallExpression() || parent.isNewExpression()) {
      const c = parent.node.callee;
      if (NO_WRAP_CALLS.has(c.property?.name || c.name)) return true;
    }
    if (parent.isTaggedTemplateExpression()) return true;
    return false;
  };
  traverse(ast, {
    StringLiteral(p) {
      const v = p.node.value;
      if (!RU.test(v) || DATA.has(v) || blocked(p)) return;
      edits.push([p.node.start, p.node.end, `${T}(${quote(v)})`]);
    },
    TemplateLiteral(p) {
      const parts = p.node.quasis.map(q => q.value.cooked);
      if (!RU.test(parts.join('')) || blocked(p)) return;
      const text = [],
        params = [];
      p.node.quasis.forEach((q, i) => {
        text.push(q.value.cooked);
        const expr = p.node.expressions[i];
        if (expr) {
          text.push(`{${i}}`);
          params.push(`${i}: ${code.slice(expr.start, expr.end)}`);
        }
      });
      edits.push([p.node.start, p.node.end, `${T}(${quote(text.join(''))}, { ${params.join(', ')} })`]);
      p.skip();
    },
  });
  if (!edits.length) continue;
  edits.sort((a, b) => b[0] - a[0]);
  let out = code,
    lastStart = Infinity;
  for (const [s, e, text] of edits) {
    if (e > lastStart) continue;
    out = out.slice(0, s) + text + out.slice(e);
    lastStart = s;
  }
  if (!/from '\.\/i18n\.js'/.test(out)) {
    const first = out.search(/^import /m);
    const line = T === 'tr' ? "import { t as tr } from './i18n.js';\n" : "import { t } from './i18n.js';\n";
    out = first >= 0 ? out.slice(0, first) + line + out.slice(first) : line + out;
  } else if (T === 't' && !/import \{[^}]*\bt\b[^}]*\} from '\.\/i18n\.js'/.test(out)) {
    out = out.replace(
      /import \{([^}]*)\} from '\.\/i18n\.js';/,
      (m, g) => `import {${g.trimEnd()}, t } from './i18n.js';`,
    );
  } else if (T === 'tr' && !/\bt as tr\b/.test(out)) {
    out = out.replace(
      /import \{([^}]*)\} from '\.\/i18n\.js';/,
      (m, g) => `import {${g.trimEnd()}, t as tr } from './i18n.js';`,
    );
  }
  writeFileSync(file, out);
  total += edits.length;
  console.log(`${file.replace(dir, 'src/')}: ${edits.length}`);
}
console.log(`Обёрнуто: ${total}`);
