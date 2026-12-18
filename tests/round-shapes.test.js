// Сторож формы.
// --radius-round — это 50%: на квадрате получается круг (точка, аватар, значок), на кнопке с текстом — овал,
// которого нет в дизайн-системе. Поэтому блок с --radius-round обязан задавать и ширину, и высоту (круг).
// Кнопки и подсказки собираются из готовых компонентов (.btn, .field) со скруглением --radius.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : name.endsWith('.css') ? [path] : [];
  });

// модификатор круга у элемента, размер которого задаёт базовый класс
const ALLOWED = {
  'src/deal-filter.css: .df-radio': 'переключатель в фильтре: размер задаёт .df-check',
};

test('скругление --radius-round — только у кругов: блок задаёт ширину и высоту', () => {
  const bad = [];
  for (const file of walk(join(root, 'src'))) {
    if (file.endsWith('tokens.css')) continue;
    const css = readFileSync(file, 'utf8');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/border-radius:\s*var\(--radius-round\)/.test(body)) continue;
      const sized =
        /(^|[;\s])(width|inline-size|min-width):/.test(body) && /(^|[;\s])(height|block-size|min-height):/.test(body);
      const square = /aspect-ratio:\s*1\b/.test(body);
      const where = `${relative(root, file)}: ${selector.trim().split('\n').pop()}`;
      if (!sized && !square && !ALLOWED[where]) bad.push(where);
    }
  }
  assert.deepEqual(bad, [], 'овал вместо круга — задайте ширину и высоту или возьмите --radius:\n' + bad.join('\n'));
});
