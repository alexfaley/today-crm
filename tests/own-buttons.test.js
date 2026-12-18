// Сторож компонентов («какие ещё дыры в дизайн-системе»). Кнопка с рамкой и фоном рисуется
// классом .btn из src/ui.css. Самодельных кнопок в стилях экранов — tests/own-buttons.json; список
// только сокращается: новая кнопка со своей рамкой и фоном роняет тест. Убрали старую — удалите её из списка.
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

// блок стилей кнопки (button или .btn в селекторе), который сам задаёт и фон, и рамку
export function ownButtons(files) {
  const found = [];
  for (const file of files) {
    if (/\/(ui|tokens)\.css$/.test(file)) continue;
    for (const [, selector, body] of readFileSync(file, 'utf8').matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const last = selector.trim().split('\n').pop().trim();
      const button = /(^|[\s>+~,])button(\.[\w-]+|:[\w-]+|\[|$)/.test(last) || /\bbtn\b/.test(last);
      const filled = /(^|[;\s])background(-color)?:\s*(?!none|transparent|inherit)/.test(body);
      const framed = /(^|[;\s])border:\s*(?!0|none)/.test(body);
      if (button && filled && framed) found.push(`${relative(root, file)}: ${last}`);
    }
  }
  return found;
}

test('новые кнопки — классом .btn: самодельных не прибавляется', () => {
  const known = new Set(JSON.parse(readFileSync(join(root, 'tests/own-buttons.json'), 'utf8')));
  const now = ownButtons(walk(join(root, 'src')));
  const added = now.filter(item => !known.has(item));
  assert.deepEqual(
    added,
    [],
    'кнопка со своей рамкой и фоном — возьмите .btn (btn-sm, btn-primary, btn-ghost):\n' + added.join('\n'),
  );
  const gone = [...known].filter(item => !now.includes(item));
  assert.deepEqual(gone, [], 'этих кнопок больше нет — уберите их из tests/own-buttons.json:\n' + gone.join('\n'));
});
