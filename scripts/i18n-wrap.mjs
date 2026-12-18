#!/usr/bin/env node
// today CRM: разовый помощник локализации. Оборачивает русский текст разметки в t(): текст между тегами,
// строковые атрибуты (placeholder, title, aria-label, label…) и строки внутри {…} в разметке (в том числе ? : и &&),
// шаблонные строки `…${x}…` — в t('… {0} …', { 0: x }). Строки в обычном коде (массивы, сравнения с данными базы,
// тексты ошибок) не трогает: их проверяют руками — часть из них данные («Связаться» — тип задачи в базе).
//   node scripts/i18n-wrap.mjs src/Файл.jsx …     — переписать файлы
//   node scripts/i18n-wrap.mjs --report src/*.jsx  — только показать оставшиеся русские строки в коде
import { readFileSync, writeFileSync } from 'node:fs';
import { parseSync, traverse } from '@babel/core';

const RU = /[А-Яа-яЁё]/;
const SKIP_ATTR = new Set([
  'className',
  'key',
  'id',
  'htmlFor',
  'role',
  'type',
  'name',
  'form',
  'href',
  'src',
  'value',
  'defaultValue',
  'data-chart-value',
  'data-chart-drill',
  'k',
]);
const quote = s => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
const args = process.argv.slice(2);
const report = args.includes('--report');
const files = args.filter(a => !a.startsWith('--'));

// подписи в коде: [ключ, 'Подпись'] (ключ — латиница или число), { label: 'Подпись' }, new Error('…'),
// message('…') и подобные вызовы, которые показывают текст человеку
const UI_KEYS = new Set([
  'label',
  'title',
  'hint',
  'placeholder',
  'empty',
  'text',
  'tip',
  'description',
  'caption',
  'header',
  'message',
  'note',
  'error',
  'confirm',
  'action',
  'help',
  'unit',
  'short',
  'long',
  'plural',
]);
const UI_CALLS = new Set([
  'message',
  'onError',
  'setError',
  'setStatus',
  'setHint',
  'setMessage',
  'setNote',
  'alert',
  'confirm',
  'toast',
  'fail',
  'notify',
  'setState',
  'setText',
]);
const isKey = node =>
  (node?.type === 'StringLiteral' && /^[\w:.\-/]*$/.test(node.value)) ||
  node?.type === 'NumericLiteral' ||
  node?.type === 'BooleanLiteral' ||
  node?.type === 'NullLiteral';
function uiContext(p) {
  const parent = p.parentPath;
  if (!parent) return false;
  if (parent.isArrayExpression()) {
    const els = parent.node.elements;
    const i = els.indexOf(p.node);
    return i >= 1 && isKey(els[0]);
  }
  if (parent.isObjectProperty() && p.key === 'value') {
    const k = parent.node.key;
    return UI_KEYS.has(k.name || k.value);
  }
  if (parent.isNewExpression() && parent.node.callee.name === 'Error') return true;
  if (parent.isCallExpression()) {
    const c = parent.node.callee;
    return UI_CALLS.has(c.name || c.property?.name);
  }
  return false;
}

// строка внутри разметки: родители до {…} — только ? : (ветки), && / || (правая часть), скобки
function inJsx(path) {
  let p = path;
  for (;;) {
    const parent = p.parentPath;
    if (!parent) return false;
    if (uiContext(p)) return true;
    if (parent.isJSXExpressionContainer()) {
      const attr = parent.parentPath;
      if (attr?.isJSXAttribute() && SKIP_ATTR.has(attr.node.name.name)) return false;
      return true;
    }
    if (parent.isConditionalExpression() && p.key !== 'test') {
      p = parent;
      continue;
    }
    if (parent.isLogicalExpression() && p.key === 'right') {
      p = parent;
      continue;
    }
    return false;
  }
}

let total = 0;
for (const file of files) {
  const code = readFileSync(file, 'utf8');
  const ast = parseSync(code, {
    filename: file,
    babelrc: false,
    configFile: false,
    sourceType: 'module',
    parserOpts: { plugins: ['jsx'] },
  });
  const edits = [];
  const left = [];
  // своя переменная t в файле (t => …, const t = …) спрятала бы импорт — тогда функция перевода зовётся tr
  let shadow = false;
  traverse(ast, {
    Scope(path) {
      if (path.scope.bindings.t && path.scope.bindings.t.kind !== 'module') shadow = true;
    },
  });
  const T = /import \{[^}]*\bt as tr\b/.test(code)
    ? 'tr'
    : /import \{[^}]*\bt\b[^}]*\} from '\.\/i18n\.js'/.test(code)
      ? 't'
      : shadow
        ? 'tr'
        : 't';
  traverse(ast, {
    JSXText(path) {
      const v = path.node.value;
      if (!RU.test(v)) return;
      const start = v.search(/\S/),
        end = v.length - (v.length - v.trimEnd().length);
      const core = v.slice(start, end).replace(/\s*\n\s*/g, ' ');
      edits.push([path.node.start + start, path.node.start + end, `{${T}(${quote(core)})}`]);
    },
    JSXAttribute(path) {
      const val = path.node.value;
      const name = path.node.name.name;
      if (!val || val.type !== 'StringLiteral' || !RU.test(val.value) || SKIP_ATTR.has(name)) return;
      edits.push([val.start, val.end, `{${T}(${quote(val.value)})}`]);
    },
    StringLiteral(path) {
      if (!RU.test(path.node.value) || path.parentPath.isJSXAttribute()) return;
      if (path.parentPath.isCallExpression() && ['t', 'tr'].includes(path.parentPath.node.callee.name)) return;
      if (path.parentPath.isImportDeclaration()) return;
      if (inJsx(path)) edits.push([path.node.start, path.node.end, `${T}(${quote(path.node.value)})`]);
      else left.push([path.node.loc.start.line, path.node.value]);
    },
    TemplateLiteral(path) {
      const text = path.node.quasis.map(q => q.value.cooked).join('');
      if (!RU.test(text)) return;
      if (path.parentPath.isTaggedTemplateExpression()) return;
      if (!inJsx(path)) {
        left.push([path.node.loc.start.line, '`' + path.node.quasis.map(q => q.value.cooked).join('${…}') + '`']);
        return;
      }
      const parts = [],
        params = [];
      path.node.quasis.forEach((q, i) => {
        parts.push(q.value.cooked);
        const expr = path.node.expressions[i];
        if (expr) {
          parts.push(`{${i}}`);
          params.push(`${i}: ${code.slice(expr.start, expr.end)}`);
        }
      });
      edits.push([path.node.start, path.node.end, `${T}(${quote(parts.join(''))}, { ${params.join(', ')} })`]);
      path.skip();
    },
  });
  if (report) {
    for (const [line, v] of left) console.log(`${file}:${line}  ${v}`);
    total += left.length;
    continue;
  }
  if (!edits.length) continue;
  // вложенные правки (строка внутри уже переписанного шаблона) не применяем дважды
  edits.sort((a, b) => b[0] - a[0]);
  let out = code,
    lastStart = Infinity;
  for (const [s, e, text] of edits) {
    if (e > lastStart) continue;
    out = out.slice(0, s) + text + out.slice(e);
    lastStart = s;
  }
  if (!/from '\.\/i18n\.js'/.test(out)) {
    const firstImport = out.search(/^import /m);
    const line = T === 'tr' ? "import { t as tr } from './i18n.js';\n" : "import { t } from './i18n.js';\n";
    out = firstImport >= 0 ? out.slice(0, firstImport) + line + out.slice(firstImport) : line + out;
  }
  writeFileSync(file, out);
  total += edits.length;
  console.log(`${file}: ${edits.length}`);
}
console.log(report ? `Русских строк в коде осталось: ${total}` : `Обёрнуто: ${total}`);
