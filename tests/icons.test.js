import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(jsx?|mjs)$/.test(name) ? [path] : [];
  });
const files = walk(join(root, 'src')).filter(file => !file.endsWith('/icons.jsx'));
const icons = readFileSync(join(root, 'src/icons.jsx'), 'utf8');
const drawn = [...icons.matchAll(/^export const (\w+) = icon\(/gm)].map(m => m[1]);
const imports = file =>
  [...readFileSync(file, 'utf8').matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/icons\.jsx'/gs)].flatMap(m =>
    m[1]
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  );

test('значки только свои: lucide-react нет, всё нужное нарисовано, ненужного нет', () => {
  const stock = [],
    missing = [],
    used = new Set();
  for (const file of files) {
    const name = relative(root, file);
    if (/from\s+['"]lucide-react['"]/.test(readFileSync(file, 'utf8'))) stock.push(name);
    for (const icon of imports(file)) {
      used.add(icon);
      if (!drawn.includes(icon) && !['ICONS', 'ICON_SIZES'].includes(icon)) missing.push(`${name}: ${icon}`);
    }
  }
  assert.deepEqual(stock, [], 'стоковые значки lucide-react:\n' + stock.join('\n'));
  assert.deepEqual(missing, [], 'значка нет в src/icons.jsx:\n' + missing.join('\n'));
  assert.deepEqual(
    drawn.filter(icon => !used.has(icon)),
    [],
    'значок нарисован, но нигде не нужен — убрать или найти ему место',
  );
});

test('размер значка — только шкалой, толщина линии одна на все', () => {
  const bad = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8'),
      names = new Set([...imports(file), 'Icon']);
    for (const m of text.matchAll(/<([A-Z]\w*)\b([^<>]*?)\/?>/g)) {
      if (!names.has(m[1])) continue;
      const attrs = m[2];
      const size = /\ssize=(?:"([^"]*)"|\{([^}]*)\})/.exec(attrs);
      // каталог значков (/settings#icons) перебирает шкалу ICON_SIZES сам
      const catalog = relative(root, file) === 'src/SettingsPage.jsx' && size?.[2] === 'size';
      if (!catalog && (!size || !['xs', 'sm', 'md', 'lg', 'xl'].includes(size[1]) || /strokeWidth/.test(attrs)))
        bad.push(`${relative(root, file)}: ${m[0].replace(/\s+/g, ' ').slice(0, 90)}`);
    }
  }
  assert.deepEqual(bad, [], 'size="xs|sm|md|lg|xl", без strokeWidth:\n' + bad.join('\n'));
});
