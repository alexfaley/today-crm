// Сторож образа: сервер и скрипты импортируют модули из src/, а в рабочий образ src/ целиком не попадает.
// Каждый такой модуль и всё, что он импортирует из src/, должны быть скопированы в Dockerfile отдельной строкой,
// иначе контейнер не запустится.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = dir =>
  readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : /\.(m?js)$/.test(name) ? [path] : [];
  });

test('модули src/, нужные серверу и скриптам, копируются в рабочий образ', () => {
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  const used = new Set();
  for (const file of [...walk(join(root, 'server')), ...walk(join(root, 'scripts'))])
    // и `import x from '…'`, и импорт без имён `import '…'` (так пропустили src/i18n-dicts.js)
    for (const [, name] of readFileSync(file, 'utf8').matchAll(/(?:from|import)\s*'(?:\.\.\/)+src\/([\w-]+\.js)'/g))
      used.add(name);
  // и всё, что эти модули сами импортируют из src/ (i18n.js → storage.js → json.js)
  const queue = [...used];
  while (queue.length) {
    const name = queue.pop();
    for (const [, next] of readFileSync(join(root, 'src', name), 'utf8').matchAll(
      /(?:from|import)\s*'\.\/([\w-]+\.js)'/g,
    ))
      if (!used.has(next)) {
        used.add(next);
        queue.push(next);
      }
  }
  const missing = [...used].filter(name => !dockerfile.includes(`/app/src/${name} ./src/${name}`));
  assert.deepEqual(
    missing,
    [],
    'добавьте в Dockerfile: COPY --from=build --chown=node:node /app/src/<файл> ./src/<файл>',
  );
});

// окно отчётов собирается своим файлом vite.embed.config.js со страницей embed-reports.html; в образ они
// не попали, и сборка образа упала в CI. Всё, что читает npm run build из корня, копируется в стадию сборки
test('страницы и настройки сборки из корня копируются в стадию сборки образа', () => {
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  const copied = dockerfile
    .split('\n')
    .filter(line => /^COPY (?!--from)/.test(line))
    .flatMap(line => line.split(/\s+/).slice(1, -1));
  const inputs = readdirSync(root).filter(name => /\.html$/.test(name) || /^vite.*\.config\.js$/.test(name));
  for (const name of inputs) assert.ok(copied.includes(name), `${name} нет в COPY Dockerfile`);
});
